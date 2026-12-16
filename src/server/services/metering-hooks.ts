/**
 * @fileoverview The event hooks the metering lifecycle fires, their no-op default, and the announcement of a settle that failed
 * after the work was served.
 * @layer server
 */

import type { Logger } from '@nestjs/common'
import type { SettleFailedEventData, UsageRecord } from '../../shared'
import { absorbHostCall } from '../utils/absorb-host-call'
import { assertPayer } from '../utils/argument-guards'
import { MAX_DETAIL_CHARS } from '../utils/detail-text'
import { fieldOf } from '../utils/field-names'
import { logEvent } from '../utils/log-event'
import { LOG_EVENTS } from '../utils/log-events'
import { describeError, errorCodeOf } from '../errors/describe-error'
import type { HoldCaller } from '../interfaces'
import type { LedgerService } from './ledger.service'

/** The event hooks the lifecycle fires; the module wires them to the dispatcher (default no-op). */
export interface MeteringEventHooks {
  usageRecorded(record: UsageRecord): Promise<void>
  priceMissing(record: UsageRecord): Promise<void>
  holdReleased(record: UsageRecord, reason: string, expired: boolean): Promise<void>
  usageReversed(original: UsageRecord, reversalRecordId: string, reason: string): Promise<void>
  settleFailed(
    tenantId: string,
    scope: HoldCaller['scope'],
    data: SettleFailedEventData
  ): Promise<void>
  audit(action: string, details: Record<string, unknown>, actor?: string): Promise<void>
}

/** A promise that has resolved with nothing, for a hook that has nothing to do. */
function resolvedNothing(): Promise<void> {
  return new Promise<void>((resolve) => {
    resolve()
  })
}

/** The no-op hooks used until the event dispatcher is wired. */
export const NOOP_EVENT_HOOKS: MeteringEventHooks = {
  usageRecorded: (): Promise<void> => resolvedNothing(),
  priceMissing: (): Promise<void> => resolvedNothing(),
  holdReleased: (): Promise<void> => resolvedNothing(),
  usageReversed: (): Promise<void> => resolvedNothing(),
  settleFailed: (): Promise<void> => resolvedNothing(),
  audit: (): Promise<void> => resolvedNothing()
}

/** Where a settle failed, and the hold it was for when there was one. */
export interface SettleSite {
  where: SettleFailedEventData['where']
  holdId?: string
}

/**
 * Log and emit a failed settle with the error's code, never its message. Nothing is announced when the hold's row is posted, since
 * there is then no usage to reconcile; a row that cannot be read is announced. Never throws, so the caller's error is the one that
 * reaches the client.
 *
 * @param deps The ledger to read the row from and the hooks to emit through.
 * @param logger The caller's logger.
 * @param site Where the settle failed.
 * @param caller The tenant and payer scope from the host's verified auth context; read only inside the guarded block.
 * @param error What the settle threw.
 */
export async function announceSettleFailure(
  deps: { ledger: LedgerService; events: MeteringEventHooks },
  logger: Logger,
  site: SettleSite,
  caller: HoldCaller,
  error: unknown
): Promise<void> {
  const { holdId, where } = site
  const subject = holdId === undefined ? 'a metered call' : 'a hold'
  // The logger is the host's, and a line it cannot write must not replace the settle error.
  const warn = (line: string, failed: unknown): void => {
    absorbHostCall(logger, LOG_EVENTS.settleFailed, () => {
      logEvent(logger, LOG_EVENTS.settleFailed, line, {
        where,
        ...(holdId !== undefined ? { holdId } : {}),
        error: describeError(failed)
      })
    })
  }
  try {
    if (holdId !== undefined && (await deps.ledger.findById(holdId))?.status === 'posted') return
  } catch {
    // The row's state is unknown, so the failure is announced.
  }
  warn(`${subject} was not settled`, error)
  const errorCode = errorCodeOf(error)
  try {
    // The caller may name no payer, and an event nobody can be told about is not emitted.
    assertPayer(caller)
    // Bounded like any supplied value an error may carry, and without the NUL a text column cannot hold.
    const given = fieldOf(caller, 'correlationId')
    const correlationId =
      typeof given === 'string' && given.length <= MAX_DETAIL_CHARS && !given.includes('\u0000')
        ? given
        : undefined
    await deps.events.settleFailed(caller.tenantId, caller.scope, {
      ...(holdId !== undefined ? { holdId } : {}),
      ...(correlationId !== undefined ? { correlationId } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
      where
    })
  } catch (failure) {
    warn(`the settle-failed event for ${subject} was not delivered`, failure)
  }
}
