/**
 * @fileoverview The `as const` lists that are not exported, pinned through what they make the library accept or refuse: the
 * rates of a price, the optional text of a metering context, the refund modes and the default statuses of a report.
 * @layer server
 */

import { InMemoryLedgerStore } from '../../test/fakes/in-memory-ledger-store'
import { InMemoryPricingStore } from '../../test/fakes/in-memory-pricing-store'
import { InMemoryWalletStore } from '../../test/fakes/in-memory-wallet-store'
import { AiTokensException } from './errors'
import { PricingService } from './services/pricing.service'
import { UsageReportService } from './services/usage-report.service'
import { WalletService } from './services/wallet.service'
import { assertEstimateCostInput, assertMeteringContext } from './utils/argument-guards'

/** The `details.reason` of the refusal `run` throws, or `accepted`. */
async function reasonOf(run: () => unknown): Promise<string> {
  try {
    await run()
  } catch (error) {
    if (!(error instanceof AiTokensException)) throw error
    return (error.getResponse() as { error: { details: { reason: string } } }).error.details.reason
  }
  return 'accepted'
}

const RATE_FIELDS = [
  'inputNanoUsdPerMillion',
  'outputNanoUsdPerMillion',
  'cacheReadNanoUsdPerMillion',
  'cacheWrite5mNanoUsdPerMillion',
  'cacheWrite1hNanoUsdPerMillion',
  'reasoningNanoUsdPerMillion',
  'audioInNanoUsdPerMillion',
  'audioOutNanoUsdPerMillion',
  'imageInNanoUsdPerMillion',
  'imageOutNanoUsdPerMillion',
  'tierInputNanoUsdPerMillion',
  'tierOutputNanoUsdPerMillion'
]

const CONTEXT_TEXT_FIELDS = [
  'requestedBy',
  'baseModel',
  'idempotencyKey',
  'correlationId',
  'systemCostCategory'
]

const PRICE = { provider: 'openai', model: 'gpt-5', operation: 'chat', effectiveFrom: new Date(0) }

describe('the rates of a price', () => {
  it.each(RATE_FIELDS)('refuses %s when it is not a bigint', async (field) => {
    // Scenario: a number where a bigint rate is read is refused with the field named.
    const service = new PricingService(
      { pricing: { cacheTtlMs: 0, modelAliases: {} } } as never,
      new InMemoryPricingStore()
    )
    expect(await reasonOf(() => service.upsertPrice({ ...PRICE, [field]: 5 } as never))).toBe(
      `${field} must be a bigint from 0 to 9223372036854775807`
    )
  })

  it.each(['provider', 'model', 'operation'])(
    'refuses a price whose %s is not text',
    async (field) => {
      // Scenario: the identifying fields of a price are text.
      const service = new PricingService(
        { pricing: { cacheTtlMs: 0, modelAliases: {} } } as never,
        new InMemoryPricingStore()
      )
      expect(await reasonOf(() => service.upsertPrice({ ...PRICE, [field]: 5 } as never))).toBe(
        `${field} must be a string`
      )
    }
  )
})

describe('the text fields of a metering context', () => {
  const context = { tenantId: 't', scope: { type: 'user', id: 'u' }, feature: 'f' }

  it.each(CONTEXT_TEXT_FIELDS)('refuses %s when it is not text', async (field) => {
    // Scenario: a number where optional text is read is refused with the field named.
    expect(
      await reasonOf(() => {
        assertMeteringContext({ ...context, [field]: 5 })
      })
    ).toBe(`context.${field} must be a string`)
  })

  it('accepts a context whose optional text is left out', async () => {
    // Scenario: no table holds a field a plain context lacks.
    expect(
      await reasonOf(() => {
        assertMeteringContext(context)
      })
    ).toBe('accepted')
  })

  it.each(['provider', 'model', 'operation'])(
    'refuses an estimate whose %s is not text',
    async (field) => {
      // Scenario: the three identifying fields of an estimate are text.
      const input = {
        provider: 'p',
        model: 'm',
        operation: 'o',
        inputTokens: 1,
        maxOutputTokens: 1
      }
      expect(
        await reasonOf(() => {
          assertEstimateCostInput({ ...input, [field]: 5 })
        })
      ).toBe(`${field} must be a string`)
    }
  )
})

describe('the refund modes of a wallet', () => {
  const ref = { tenantId: 't1', ownerType: 'user', ownerId: 'u1' } as const
  const service = (): WalletService =>
    new WalletService(new InMemoryWalletStore(), {
      enabled: true,
      creditRateNanoUsd: 1_000_000_000n,
      overdraftNanoUsd: 0n,
      burnOrder: 'expiry'
    })

  it('refuses a mode that is not source or unallocated', async () => {
    // Scenario: a typo in the mode must not be read as the default.
    const reason = await reasonOf(() =>
      service().refund(ref, {
        amountNanoUsd: 1n,
        idempotencyKey: 'k',
        reason: 'r',
        restore: 'other'
      } as never)
    )
    expect(reason).toBe("refund restore must be 'source' or 'unallocated'")
  })

  it.each(['source', 'unallocated'])('does not refuse the mode %s as a mode', async (restore) => {
    // Scenario: both modes pass the mode check; whatever else follows is not the mode refusal.
    const reason = await reasonOf(() =>
      service().refund(ref, {
        amountNanoUsd: 1n,
        idempotencyKey: 'k',
        reason: 'r',
        restore
      } as never)
    )
    expect(reason).not.toBe("refund restore must be 'source' or 'unallocated'")
  })
})

describe('the default statuses of a report', () => {
  it('asks the ledger for the posted and reversed statuses when no status is given', async () => {
    // Scenario: the ledger is asked for exactly the settled statuses.
    const ledgerStore = new InMemoryLedgerStore()
    const query = jest.spyOn(ledgerStore, 'query')
    const report = new UsageReportService(
      ledgerStore,
      new InMemoryPricingStore(),
      { currency: 'USD', reporting: { maxExportRows: 10 } },
      () => undefined
    )
    await report.summarize({ tenantId: 't', from: new Date(0), to: new Date(1), groupBy: [] })
    expect(query.mock.calls[0]?.[0]?.status).toStrictEqual(['posted', 'reversed'])
  })
})
