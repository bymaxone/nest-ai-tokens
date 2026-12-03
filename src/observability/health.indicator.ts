/**
 * @fileoverview The readiness indicator of the library: `up` when the store answers its optional `ping()` within a bound shorter
 * than the core indicator timeout, `up` with a "no ping" detail when the store offers none. Details carry no secret and no error text.
 * @layer observability
 */

import { BymaxHealthIndicator, type HealthIndicatorResult, type IHealthIndicator } from '@bymax-one/nest-core/health'
import { BYMAX_AI_TOKENS_LEDGER_STORE, type ILedgerStore } from '@bymax-one/nest-ai-tokens'
import { Inject, Injectable } from '@nestjs/common'
import { withDeadline } from './deadline'

/** The bound on one ping, in milliseconds: below the core's 5 000 ms default indicator timeout, so the indicator reports `down` before the core does. */
export const PING_TIMEOUT_MS = 3_000

/** Readiness of the library's store. */
@BymaxHealthIndicator()
@Injectable()
export class AiTokensHealthIndicator implements IHealthIndicator {
  readonly name = 'ai_tokens'

  constructor(@Inject(BYMAX_AI_TOKENS_LEDGER_STORE) private readonly store: ILedgerStore) {}

  /** Ping the store, bounded; never rejects. */
  async check(signal?: AbortSignal): Promise<HealthIndicatorResult> {
    const store = this.store
    if (typeof store.ping !== 'function') return { status: 'up', details: { ping: 'not supported by the store' } }
    try {
      await withDeadline((own) => (store.ping as (signal?: AbortSignal) => Promise<void>)(own), PING_TIMEOUT_MS, signal)
      return { status: 'up' }
    } catch {
      return { status: 'down', details: { ping: 'failed' } }
    }
  }
}
