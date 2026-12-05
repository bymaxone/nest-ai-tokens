/**
 * @fileoverview The `meter()` flow of `MeteringService`: hold → run the function → capture (release on error), or the
 * post-hoc `record({ enforce: true })` when no estimate is given. It reaches the service only through the calls named in
 * `MeterFlow`, so each of them stays the service's own method.
 * @layer server
 */

import type { Hold, HoldCaller, HoldEstimate, MeterResult, MeteringContext } from '../interfaces'
import type { UsageRecord } from '../../shared'
import type { TelemetryEmitter } from '../telemetry/otel-emitter'
import { settled } from '../utils/host-settled'
import { assertMeterContext, postHocInput } from './metering-hold-record'
import type { RecordInput } from './metering-inputs'
import type { RecordOutcome } from './record-replay'

/** What the `meter()` flow calls on the service that owns it. */
export interface MeterFlow {
  now: () => Date
  telemetry: TelemetryEmitter
  recordSettled: (input: RecordInput, onAppended?: () => void) => Promise<RecordOutcome>
  hold: (context: MeteringContext, estimate: HoldEstimate) => Promise<Hold>
  capture: (
    hold: Hold,
    caller: HoldCaller,
    usage: unknown,
    preset: MeteringContext['preset']
  ) => Promise<UsageRecord>
  release: (hold: Hold, caller: HoldCaller, reason: string) => Promise<void>
  reportSettleFailure: (
    hold: Hold | undefined,
    caller: HoldCaller,
    error: unknown,
    where: 'meter'
  ) => Promise<void>
}

/** Run `fn` under the metering of `flow`: with an estimate it holds first and settles by capture, without one it records post-hoc. */
export async function meterFlow<T>(
  flow: MeterFlow,
  fn: () => Promise<T>,
  context: MeteringContext,
  extract: (result: T) => unknown,
  estimate?: HoldEstimate
): Promise<MeterResult<T>> {
  const startedAt = flow.now().getTime()
  if (estimate === undefined) {
    assertMeterContext(context)
    const result = await settled(fn(), true)
    const row = { appended: false }
    try {
      const { record: usage, replayed } = await flow.recordSettled(
        postHocInput(context, extract(result)),
        () => (row.appended = true)
      )
      if (!replayed) flow.telemetry.recordDuration(usage, flow.now().getTime() - startedAt)
      return { result, usage }
    } catch (error) {
      if (!row.appended) await flow.reportSettleFailure(undefined, context, error, 'meter')
      throw error
    }
  }
  const hold = await flow.hold(context, estimate)
  let result: T
  try {
    result = await settled(fn(), true)
  } catch (error) {
    await flow.release(hold, context, 'metered function threw')
    throw error
  }
  try {
    const usage = await flow.capture(hold, context, extract(result), context.preset)
    flow.telemetry.recordDuration(usage, flow.now().getTime() - startedAt)
    return { result, usage }
  } catch (error) {
    // Release so a failed capture strands no wallet or budget headroom for the TTL (a posted
    // hold is left as it is), then announce the usage. Neither masks the original error.
    try {
      await flow.release(hold, context, 'capture failed')
    } catch {
      // The release failed: the original failure is rethrown below, and the hold is left for the reaper.
    }
    await flow.reportSettleFailure(hold, context, error, 'meter')
    throw error
  }
}
