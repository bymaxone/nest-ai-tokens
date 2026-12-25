/**
 * @fileoverview E2E: the admin price action on real PostgreSQL. A save is a new version that ends the one in force, a scheduled one
 * is refused unless it is replaced, a rate at the largest 64-bit value round-trips as text, a rate past it is refused before the
 * store is written, and each accepted save records one audit event.
 * @layer test
 */

import { Test } from '@nestjs/testing'
import { BymaxAiTokensModule, PricingService } from '@bymax-one/nest-ai-tokens'
import type { AiTokensEvent, AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { AiTokensErrorResponse } from '@bymax-one/nest-ai-tokens/shared'
import { BymaxAiTokensAdminModule } from '../../src/admin/admin.module'
import { AiTokensAdminActionsService } from '../../src/admin/actions/admin-actions.service'
import { startPostgres, type PostgresFixture } from './harness'

let pg: PostgresFixture
let actions: AiTokensAdminActionsService
let pricing: PricingService
let close: () => Promise<void>
const audits: AiTokensEvent[] = []

beforeAll(async () => {
  pg = await startPostgres()
  const sink = {
    deliver: (event: AiTokensEvent): Promise<void> => {
      if (event.type === 'ai_tokens.audit') audits.push(event)
      return Promise.resolve()
    }
  }
  const moduleRef = await Test.createTestingModule({
    imports: [
      BymaxAiTokensModule.forRoot({
        store: pg.store,
        events: { sink },
        scopeResolver: (): never => {
          throw new Error('unused')
        }
      }),
      BymaxAiTokensAdminModule.forRoot()
    ]
  }).compile()
  await moduleRef.init()
  actions = moduleRef.get(AiTokensAdminActionsService)
  pricing = moduleRef.get(PricingService)
  close = () => moduleRef.close()
}, 180_000)
afterAll(async () => {
  await close()
  await pg.stop()
})
beforeEach(() => {
  audits.length = 0
})

/** The code a rejection carries. */
async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
    return undefined
  } catch (error) {
    return ((error as AiTokensException).getResponse() as AiTokensErrorResponse).error.code
  }
}

const HOUR = 3_600_000

/** A save of one tariff key, with `over` replacing members. */
function save(model: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    provider: 'openai',
    model,
    operation: 'chat',
    rates: { inputNanoUsdPerMillion: '1000', outputNanoUsdPerMillion: '4000' },
    reason: 'e2e',
    actor: 'op-1',
    ...over
  }
}

describe('admin price action on PostgreSQL', () => {
  /** Invariant: a price is saved by the real module with `wallets` and `budgets` off, and the actions that need them are refused. */
  it('edge 24: saves a price through the module while wallets and budgets are not configured', async () => {
    const view = await actions.upsertPrice(save('e2e-edge-24'))
    expect(view).toMatchObject({
      state: 'current',
      source: 'manual',
      inputNanoUsdPerMillion: '1000'
    })
    const owner = { type: 'user', id: 'u24' }
    const grant = { tenantId: 't24', owner, amount: { nanoUsd: '1' }, reason: 'r', actor: 'op-1' }
    expect(await codeOf(actions.grantCredits({ ...grant, idempotencyKey: 'g-24' }))).toBe(
      'AI_TOKENS_FEATURE_DISABLED'
    )
    const budget = {
      tenantId: 't24',
      scope: owner,
      limit: { count: 1 },
      window: 'day',
      actor: 'op-1'
    }
    expect(await codeOf(actions.upsertBudget(budget))).toBe('AI_TOKENS_FEATURE_DISABLED')
  })

  it('saves a version, ends the one in force and audits each save once', async () => {
    const first = await actions.upsertPrice(save('e2e-first'))
    expect(first).toMatchObject({
      state: 'current',
      source: 'manual',
      inputNanoUsdPerMillion: '1000'
    })
    const second = await actions.upsertPrice(
      save('e2e-first', { rates: { inputNanoUsdPerMillion: '2000' } })
    )
    expect(second.inputNanoUsdPerMillion).toBe('2000')
    expect(second.outputNanoUsdPerMillion).toBe('0')
    expect(audits).toHaveLength(2)
    const history = await pricing.getPriceHistory('openai', 'e2e-first', 'chat')
    expect(history).toHaveLength(2)
    expect(history.filter((row) => row.effectiveTo === null)).toHaveLength(1)
  })

  it('refuses a version under a scheduled one unless replaceScheduled is true', async () => {
    const later = await actions.upsertPrice(
      save('e2e-sched', { effectiveFrom: new Date(Date.now() + 2 * HOUR) })
    )
    expect(later.state).toBe('scheduled')
    const sooner = save('e2e-sched', { effectiveFrom: new Date(Date.now() + HOUR) })
    expect(await codeOf(actions.upsertPrice(sooner))).toBe('AI_TOKENS_INVALID_CONFIG')
    const replaced = await actions.upsertPrice({ ...sooner, replaceScheduled: true })
    expect(replaced.state).toBe('scheduled')
  })

  it('keeps the largest 64-bit rate exact and refuses one past it before the store', async () => {
    const view = await actions.upsertPrice(
      save('e2e-max', { rates: { inputNanoUsdPerMillion: '9223372036854775807' } })
    )
    expect(view.inputNanoUsdPerMillion).toBe('9223372036854775807')
    audits.length = 0
    const past = save('e2e-max', { rates: { inputNanoUsdPerMillion: '9223372036854775808' } })
    expect(await codeOf(actions.upsertPrice(past))).toBe('AI_TOKENS_INVALID_CONFIG')
    expect(audits).toHaveLength(0)
  })

  it('stores a unit rate and a long-context tier', async () => {
    const view = await actions.upsertPrice(
      save('e2e-tier', {
        unitRates: { web_search_requests: '10000000' },
        tierThresholdTokens: 200_000,
        rates: { inputNanoUsdPerMillion: '1', tierInputNanoUsdPerMillion: '2' }
      })
    )
    expect(view).toMatchObject({
      unitRates: { web_search_requests: '10000000' },
      tierThresholdTokens: 200_000,
      tierInputNanoUsdPerMillion: '2'
    })
  })
})
