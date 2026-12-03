/**
 * @fileoverview The readiness indicator of the library: `up` when the store answers its optional `ping()` within a bound shorter
 * than the core indicator timeout, `up` with a "no ping" detail when the store offers none. Details carry no secret and no error text.
 * One ping is in flight at a time: a check that finds one still unanswered waits on it instead of sending another, so a stalled
 * store is not given a new query by every probe.
 * @layer observability
 */

import { BymaxHealthIndicator, type HealthIndicatorResult, type IHealthIndicator } from '@bymax-one/nest-core/health'
import { BYMAX_AI_TOKENS_LEDGER_STORE, type ILedgerStore } from '@bymax-one/nest-ai-tokens'
import { Inject, Injectable } from '@nestjs/common'
import { withDeadline } from './deadline'

/** The bound on one ping, in milliseconds: below the core's 5 000 ms default indicator timeout, so the indicator reports `down` before the core does. */
export const PING_TIMEOUT_MS = 3_000

/** The ping of the store as a promise even when the store throws before it returns one, so the caller never runs on past a throw. */
async function callPing(store: ILedgerStore): Promise<void> {
  await (store.ping as () => Promise<void>)()
}

/** Readiness of the library's store. */
@BymaxHealthIndicator()
@Injectable()
export class AiTokensHealthIndicator implements IHealthIndicator {
  readonly name = 'ai_tokens'

  private inFlight: Promise<void> | undefined

  constructor(@Inject(BYMAX_AI_TOKENS_LEDGER_STORE) private readonly store: ILedgerStore) {}

  /**
   * Ping the store, bounded; never rejects.
   * The ping is sent without a signal: the store's own wait would end at an abort while its query kept running, and the next check
   * would then send another. A check that finds the earlier ping unanswered joins it and reports `down` at its own bound.
   */
  async check(signal?: AbortSignal): Promise<HealthIndicatorResult> {
    const store = this.store
    if (typeof store.ping !== 'function') return { status: 'up', details: { ping: 'not supported by the store' } }
    try {
      const ping = (this.inFlight ??= this.sendPing(store))
      await withDeadline(() => ping, PING_TIMEOUT_MS, signal)
      return { status: 'up' }
    } catch {
      return { status: 'down', details: { ping: 'failed' } }
    }
  }

  /** One ping of the store, marked in flight until the store answers or fails. */
  private async sendPing(store: ILedgerStore): Promise<void> {
    try {
      await callPing(store)
    } finally {
      this.inFlight = undefined
    }
  }
}
