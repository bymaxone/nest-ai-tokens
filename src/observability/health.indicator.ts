/**
 * @fileoverview The readiness indicator of the library: `up` when the store answers its optional `ping()` within a bound shorter
 * than the core indicator timeout, `up` with a "no ping" detail when the store offers none. Details carry no secret and no error text.
 * One ping is in flight at a time: a check that finds one still unanswered waits on it instead of sending another, so a stalled
 * store is not given a new query by every probe. A ping that has been unanswered for {@link MAX_PING_AGE_MS} is given up on, and the
 * next check sends one replacement, so a ping that never settles cannot hold the indicator down for the life of the process.
 * @layer observability
 */

import {
  BymaxHealthIndicator,
  type HealthIndicatorResult,
  type IHealthIndicator
} from '@bymax-one/nest-core/health'
import { BYMAX_AI_TOKENS_LEDGER_STORE, type ILedgerStore } from '@bymax-one/nest-ai-tokens'
import { Inject, Injectable } from '@nestjs/common'
import { withDeadline } from './deadline'

/** The bound on one ping, in milliseconds: below the core's 5 000 ms default indicator timeout, so the indicator reports `down` before the core does. */
export const PING_TIMEOUT_MS = 3_000

/** How long a ping may stay unanswered and still be shared. After that the next check sends one replacement; while a ping stays unanswered that is at most one new query per window, but a ping that fails fast is followed by a new one on the next check. The age is read from a monotonic clock, so a wall-clock step cannot stretch it. */
export const MAX_PING_AGE_MS = 4 * PING_TIMEOUT_MS

/** The result of an indicator that is down; it carries no error text. */
function down(): HealthIndicatorResult {
  return { status: 'down', details: { ping: 'failed' } }
}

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
  private flight: object | undefined
  private sentAt = 0

  constructor(@Inject(BYMAX_AI_TOKENS_LEDGER_STORE) private readonly store: ILedgerStore) {}

  /**
   * Ping the store, bounded; never rejects.
   * The ping is sent without a signal: the store's own wait would end at an abort while its query kept running, and the next check
   * would then send another. A check that finds the earlier ping unanswered joins it and reports `down` at its own bound, until that ping
   * is older than {@link MAX_PING_AGE_MS}: the next check then sends a replacement. A signal that arrives already aborted sends nothing.
   */
  async check(signal?: AbortSignal): Promise<HealthIndicatorResult> {
    const store = this.store
    if (typeof store.ping !== 'function')
      return { status: 'up', details: { ping: 'not supported by the store' } }
    if (signal?.aborted === true) return down()
    try {
      const ping = this.shared() ?? this.send(store)
      await withDeadline(() => ping, PING_TIMEOUT_MS, signal)
      return { status: 'up' }
    } catch {
      return down()
    }
  }

  /** The ping in flight, while it is younger than {@link MAX_PING_AGE_MS}. */
  private shared(): Promise<void> | undefined {
    return performance.now() - this.sentAt < MAX_PING_AGE_MS ? this.inFlight : undefined
  }

  /** Send a ping and make it the one in flight; the one it replaces, if any, no longer clears the mark when it settles. */
  private send(store: ILedgerStore): Promise<void> {
    const flight = {}
    this.flight = flight
    this.sentAt = performance.now()
    this.inFlight = this.sendPing(store, flight)
    return this.inFlight
  }

  /** One ping of the store, marked in flight until the store answers or fails, unless a replacement has taken the mark. */
  private async sendPing(store: ILedgerStore, flight: object): Promise<void> {
    try {
      await callPing(store)
    } finally {
      if (this.flight === flight) this.inFlight = undefined
    }
  }
}
