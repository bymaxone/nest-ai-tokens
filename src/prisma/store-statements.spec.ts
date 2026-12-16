/**
 * @fileoverview Unit tests of the statement builders the store calls for the ledger, the price table, a wallet's
 * entry pages and its reconcile, and of the breakdown built from the rows of the balance statement.
 * @layer prisma
 */

import { breakdownOf, type BreakdownRow } from './balance-statements'
import {
  closeOpenPriceSql,
  costSummarySql,
  existingPriceSql,
  priceHistorySql,
  resolveRateSql,
  usageQuerySql
} from './ledger-statements'
import { sql } from './sql'
import {
  reconcileWalletSql,
  walletEntriesCountSql,
  walletEntriesPageSql
} from './wallet-statements'

const T1 = new Date('2026-01-01T00:00:00.000Z')
const PRICE = { provider: 'openai', model: 'm', operation: 'chat' } as const

describe('the ledger and price statements', () => {
  /** A page carries a bound only for the bounds the caller gave. */
  it('binds the limit and the offset of the usage page only when the filter has them', () => {
    expect(usageQuerySql({ tenantId: 't1', limit: 5, offset: 10 }).values).toEqual(
      expect.arrayContaining([5, 10])
    )
    expect(usageQuerySql({ tenantId: 't1' }).text).not.toContain('LIMIT')
    expect(usageQuerySql({ tenantId: 't1' }).text).not.toContain('OFFSET')
    expect(usageQuerySql({ tenantId: 't1', limit: 5 }).text).toContain('LIMIT')
    expect(usageQuerySql({ tenantId: 't1', limit: 5 }).text).not.toContain('OFFSET')
    expect(usageQuerySql({ tenantId: 't1', offset: 10 }).text).toContain('OFFSET')
    expect(usageQuerySql({ tenantId: 't1', offset: 10 }).text).not.toContain('LIMIT')
    expect(usageQuerySql({ tenantId: 't1' }).text).toContain('FROM "ai_usage_records"')
  })

  /** The totals are one aggregate over the filtered records. */
  it('sums the cost of the filtered records in one statement', () => {
    const query = costSummarySql({ tenantId: 't1' })
    for (const column of [
      'rawCostNanoUsd',
      'billedCostNanoUsd',
      'surchargeNanoUsd',
      'totalTokens'
    ]) {
      expect(query.text).toContain(`COALESCE(SUM("${column}"), 0)::bigint`)
    }
    expect(query.text).toContain('COUNT(*)::int AS "records"')
    expect(query.values).toContain('t1')
  })

  /** The rate in force is the newest row whose interval holds the instant. */
  it('selects the newest price row in force at an instant', () => {
    const query = resolveRateSql('openai', 'm', 'chat', 'standard', T1)
    expect(query.text).toContain('ORDER BY "effectiveFrom" DESC LIMIT 1')
    expect(query.values).toEqual(['openai', 'm', 'chat', 'standard', T1, T1])
  })

  /** Closing and probing a price tuple name the same four key columns. */
  it('names the whole price tuple when it closes the open row and when it looks for one', () => {
    expect(closeOpenPriceSql(PRICE, 'standard', T1).values).toEqual([
      T1,
      T1,
      'openai',
      'm',
      'chat',
      'standard',
      T1
    ])
    expect(existingPriceSql(PRICE, 'standard').values).toEqual(['openai', 'm', 'chat', 'standard'])
  })

  /** The tier narrows the history only when it is given. */
  it('narrows the price history to a tier only when one is given', () => {
    expect(priceHistorySql('openai', 'm', 'chat', 'batch').values).toEqual([
      'openai',
      'm',
      'chat',
      'batch'
    ])
    expect(priceHistorySql('openai', 'm', 'chat').values).toEqual(['openai', 'm', 'chat'])
    expect(priceHistorySql('openai', 'm', 'chat', 'batch').text).toContain('AND "serviceTier" = ')
    expect(priceHistorySql('openai', 'm', 'chat').text).not.toContain('"serviceTier"')
  })
})

describe('the wallet entry page and reconcile statements', () => {
  const where = sql`"walletId" = ${'w1'}`

  /** The page carries a bound only for the bounds the filter has. */
  it('binds the limit and the offset of the page only when the filter has them', () => {
    expect(walletEntriesPageSql(where, { limit: 5, offset: 10 }).values).toEqual(['w1', 5, 10])
    expect(walletEntriesPageSql(where, {}).values).toEqual(['w1'])
    expect(walletEntriesPageSql(where, {}).text).not.toContain('LIMIT')
    expect(walletEntriesPageSql(where, {}).text).not.toContain('OFFSET')
    expect(walletEntriesPageSql(where, { limit: 5 }).text).not.toContain('OFFSET')
    expect(walletEntriesPageSql(where, { offset: 10 }).text).not.toContain('LIMIT')
  })

  /** The count reads the same condition as the page. */
  it('counts the entries the condition selects', () => {
    expect(walletEntriesCountSql(where).values).toEqual(['w1'])
  })

  /** Reconcile writes the spendable balance of one wallet and returns the row. */
  it('writes the spendable balance of the wallet at the given instant', () => {
    const query = reconcileWalletSql('w1', T1)
    expect(query.text).toContain('RETURNING *')
    expect(query.values).toContain('w1')
    expect(query.values).toContain(T1)
  })
})

describe('the balance breakdown', () => {
  const total: BreakdownRow = {
    kind: 'total',
    id: null,
    remaining: null,
    priority: null,
    expiresAt: null,
    reason: null,
    total: 10n
  }
  const bucket: BreakdownRow = {
    kind: 'bucket',
    id: 'g1',
    remaining: 4n,
    priority: 2,
    expiresAt: T1,
    reason: 'promo',
    total: null
  }

  /** What the buckets do not hold is the unallocated part, and a bucket carries its optional fields only when set. */
  it('reports the buckets and the unallocated part of the total', () => {
    expect(
      breakdownOf(T1, [
        total,
        bucket,
        { ...bucket, id: null, remaining: null, priority: null, expiresAt: null, reason: null }
      ])
    ).toEqual({
      asOf: T1,
      nanoUsd: 10n,
      unallocatedNanoUsd: 6n,
      buckets: [
        { grantEntryId: 'g1', remainingNanoUsd: 4n, priority: 2, expiresAt: T1, reason: 'promo' },
        { grantEntryId: '', remainingNanoUsd: 0n, priority: 0 }
      ]
    })
  })

  /** The total is the row of the total kind, wherever the statement returned it. */
  it('reads the total from the total row when a bucket row comes first', () => {
    expect(breakdownOf(T1, [bucket, total]).nanoUsd).toBe(10n)
  })

  /** Without a total row the balance is zero. */
  it('reports a zero balance when the statement returned no total row', () => {
    expect(breakdownOf(T1, [])).toEqual({
      asOf: T1,
      nanoUsd: 0n,
      unallocatedNanoUsd: 0n,
      buckets: []
    })
  })
})
