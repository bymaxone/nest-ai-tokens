/**
 * @fileoverview The statements and mappers behind the held amount and the page of entries with their usage: the shape of each statement, the
 * values it binds and the rows it maps.
 * @layer prisma
 */

import type { WalletEntriesAfterQuery } from '../server/interfaces/wallet-store.interface'
import {
  mapWalletEntryWithUsageRow,
  mapWalletHeldRow,
  walletEntriesAfterSql,
  walletHeldSql,
  type WalletEntryWithUsageRow
} from './wallet-reads-sql'

const REF = { tenantId: 't1', ownerType: 'user', ownerId: 'u1' } as const
const T1 = new Date('2026-01-01T00:00:00.000Z')
const T2 = new Date('2026-02-01T00:00:00.000Z')

function page(
  query: Partial<WalletEntriesAfterQuery> = {}
): ReturnType<typeof walletEntriesAfterSql> {
  return walletEntriesAfterSql(REF, { order: 'asc', limit: 25, ...query })
}

describe('walletHeldSql', () => {
  /** Invariant: only the open, enforced, non-system holds of the owner's scope count, and the tenant is a condition. */
  it('sums the pending enforced non-system holds of one owner of one tenant', () => {
    const statement = walletHeldSql(REF)
    expect(statement.text).toContain('COALESCE(SUM("billedCostNanoUsd"), 0)::bigint AS "nanoUsd"')
    expect(statement.text).toContain('COUNT(*)::int AS "count"')
    expect(statement.text).toContain(`"status" = 'pending' AND "enforced" AND NOT "isSystemCost"`)
    expect(statement.values).toEqual(['t1', 'user', 'u1'])
  })

  /** An owner with no hold answers no row from the database, which is nothing held. */
  it('maps an absent row to nothing held and a row to its figures', () => {
    expect(mapWalletHeldRow(undefined)).toEqual({ nanoUsd: 0n, count: 0 })
    expect(mapWalletHeldRow({ nanoUsd: 7n, count: 2 })).toEqual({ nanoUsd: 7n, count: 2 })
  })
})

describe('walletEntriesAfterSql', () => {
  /** Invariant: the wallet is found by its whole key, so an entry of another tenant's wallet is never reached. */
  it('finds the wallet by tenant, owner type and owner id, with no join on it', () => {
    const statement = page()
    expect(statement.text).toContain('e."walletId" = (SELECT "id" FROM "ai_wallets" WHERE')
    expect(statement.values.slice(0, 3)).toEqual(['t1', 'user', 'u1'])
    expect(statement.text).not.toMatch(/JOIN "ai_wallets"/)
  })

  /** Invariant: the page is chosen and limited first; the usage record joins after, by id and tenant. */
  it('limits the page inside, then joins the usage record by id and tenant, and orders outside', () => {
    const { text, values } = page()
    expect(text).toMatch(
      /FROM \(SELECT e\.\* FROM "ai_wallet_entries" e WHERE .* LIMIT \$\d+::int\) p LEFT JOIN "ai_usage_records" u ON u\."id" = p\."usageRecordId" AND u\."tenantId" = \$\d+ ORDER BY p\."seq" ASC NULLS FIRST, p\."createdAt" ASC, p\."id" ASC$/
    )
    expect(values).toContain(25)
    expect(values.filter((value) => value === 't1')).toHaveLength(2)
  })

  /** Invariant: the order is the entries' own, reversed when descending. */
  it('orders descending as the exact reverse', () => {
    expect(page({ order: 'desc' }).text).toMatch(
      /ORDER BY p\."seq" DESC NULLS LAST, p\."createdAt" DESC, p\."id" DESC$/
    )
  })

  /** Invariant: `from` is inclusive and `to` is exclusive, and each filter is there only when given. */
  it('binds only the filters given, from inclusive and to exclusive', () => {
    const none = page().text
    expect(none).not.toContain('"type"')
    expect(none).not.toContain('"createdAt" >=')
    expect(none).not.toContain('"createdAt" <')
    const all = page({ kinds: ['grant', 'debit'], from: T1, to: T2 })
    expect(all.text).toContain('e."type" = ANY(')
    expect(all.text).toContain('e."createdAt" >= ')
    expect(all.text).toContain('e."createdAt" < ')
    expect(all.values).toEqual(expect.arrayContaining([['grant', 'debit'], T1, T2]))
  })

  /** Invariant: a position with a `seq` is one predicate on it, and a unique `seq` needs no tie-break. */
  it('continues after a sequenced position by seq alone', () => {
    const up = page({ after: { seq: 10n, createdAt: T1, id: 'e10' } })
    expect(up.text).toContain('e."seq" > ')
    expect(up.text).not.toContain('UNION ALL')
    expect(up.values).not.toContain('e10')
    const down = page({ order: 'desc', after: { seq: 10n, createdAt: T1, id: 'e10' } })
    expect(down.text).toContain('e."seq" < ')
    expect(down.text).toContain('e."seq" IS NULL')
    expect(down.text).toContain('UNION ALL')
  })

  /** Invariant: after a row written before 0004 (no `seq`), the legacy rows resume by (createdAt, id) and the sequenced rows follow. */
  it('continues after an unsequenced position through the legacy rows and then the sequenced ones', () => {
    const up = page({ after: { seq: null, createdAt: T1, id: 'e1' } })
    expect(up.text).toContain('e."seq" IS NULL AND (e."createdAt", e."id") > (')
    expect(up.text).toContain('e."seq" IS NOT NULL')
    expect(up.text).toContain('UNION ALL')
    expect(up.values).toEqual(expect.arrayContaining([T1, 'e1']))
    const down = page({ order: 'desc', after: { seq: null, createdAt: T1, id: 'e1' } })
    expect(down.text).toContain('(e."createdAt", e."id") < (')
    expect(down.text).not.toContain('UNION ALL')
  })

  /** Invariant: with no position the page is the wallet's own predicate alone, with nothing joined to it by AND. */
  it('has no further predicate without a position', () => {
    expect(page().text).toMatch(/AND "ownerId" = \$3\) ORDER BY "seq" ASC NULLS FIRST/)
  })

  /** Invariant: each branch of a resumed page is ordered as its rows are: the sequenced ones by seq, the unsequenced by (createdAt, id). */
  it.each([
    ['asc', 10n, ['ORDER BY "seq" ASC, "createdAt" ASC, "id" ASC LIMIT']],
    [
      'desc',
      10n,
      [
        'ORDER BY "seq" DESC, "createdAt" DESC, "id" DESC LIMIT',
        'ORDER BY "createdAt" DESC, "id" DESC LIMIT'
      ]
    ],
    [
      'asc',
      null,
      [
        'ORDER BY "createdAt" ASC, "id" ASC LIMIT',
        'ORDER BY "seq" ASC, "createdAt" ASC, "id" ASC LIMIT'
      ]
    ],
    ['desc', null, ['ORDER BY "createdAt" DESC, "id" DESC LIMIT']]
  ] as const)('orders each branch of a %s page after seq %s', (order, seq, orders) => {
    const { text } = page({ order, after: { seq, createdAt: T1, id: 'e1' } })
    for (const expected of orders) expect(text).toContain(expected)
  })
})

describe('mapWalletEntryWithUsageRow', () => {
  const row: WalletEntryWithUsageRow = {
    id: 'e1',
    walletId: 'w1',
    type: 'debit',
    amountNanoUsd: -5n,
    priority: 0,
    effectiveAt: T1,
    expiresAt: null,
    usageRecordId: 'r1',
    idempotencyKey: 'k',
    reason: null,
    createdAt: T1,
    seq: 3n,
    balanceAfterNanoUsd: 95n,
    refundsEntryId: null,
    usageRowId: 'r1',
    usageFeature: 'chat',
    usageProvider: 'openai',
    usageModel: 'm',
    usageOperation: 'chat',
    usageTotalTokens: 12
  }

  /** The usage is the joined record's own columns, and the entry is the entry. */
  it('maps the entry and the joined usage', () => {
    expect(mapWalletEntryWithUsageRow(row)).toMatchObject({
      entry: { id: 'e1', seq: 3n },
      usage: {
        recordId: 'r1',
        feature: 'chat',
        provider: 'openai',
        model: 'm',
        operation: 'chat',
        totalTokens: 12
      }
    })
  })

  /** An entry whose record is gone, was never there or belongs to another tenant has no usage. */
  it('maps a row the join found nothing for to a null usage', () => {
    const none = {
      ...row,
      usageRowId: null,
      usageFeature: null,
      usageProvider: null,
      usageModel: null,
      usageOperation: null,
      usageTotalTokens: null
    }
    expect(mapWalletEntryWithUsageRow(none).usage).toBeNull()
  })
})
