/**
 * @fileoverview The statement and mapper of the wallet listing: the predicates it binds, the order and limit it applies inside the page,
 * the clock it judges the next expiry on, and the row it maps.
 * @layer prisma
 */

import {
  mapWalletOverviewRow,
  walletOverviewSql,
  type WalletOverviewSqlRow
} from './wallet-overview-sql'

const NOW = new Date('2026-12-24T00:00:00.000Z')

describe('walletOverviewSql', () => {
  /** Invariant: with no filter the page is the first `limit` wallets of the key order, cut before any figure is looked up. */
  it('cuts the page by the wallet key first and looks each figure up after it', () => {
    const { text, values } = walletOverviewSql({ limit: 26 })
    expect(text).toContain(
      'FROM (SELECT * FROM "ai_wallets" w  ORDER BY w."tenantId", w."ownerType", w."ownerId" LIMIT $1::int) w LEFT JOIN LATERAL'
    )
    expect(text.endsWith('ORDER BY w."tenantId", w."ownerType", w."ownerId"')).toBe(true)
    expect(text).not.toContain('WHERE w."tenantId"')
    expect(values.slice(0, 1)).toEqual([26])
  })

  /** Invariant: the tenant, the owner type and the resume key are bound values and filter inside the page. */
  it('binds the tenant, the owner type and the key to resume after', () => {
    const { text, values } = walletOverviewSql({
      tenantId: 't1',
      ownerType: 'team',
      after: { tenantId: 't1', ownerType: 'team', ownerId: 'x' },
      limit: 3
    })
    expect(text).toContain(
      'WHERE w."tenantId" = $1 AND w."ownerType" = $2 AND (w."tenantId", w."ownerType", w."ownerId") > ($3, $4, $5) ORDER BY'
    )
    expect(values.slice(0, 6)).toEqual(['t1', 'team', 't1', 'team', 'x', 3])
  })

  /** Invariant: only the open, enforced, non-system holds of the wallet's own tenant and owner count as held. */
  it('sums the pending enforced non-system holds of the wallet owner inside its tenant', () => {
    const { text } = walletOverviewSql({ limit: 1 })
    expect(text).toContain(
      `r."tenantId" = w."tenantId" AND r."scopeType" = w."ownerType" AND r."scopeId" = w."ownerId" AND r."status" = 'pending' AND r."enforced" AND NOT r."isSystemCost"`
    )
    expect(text).toContain('COALESCE(SUM(r."billedCostNanoUsd"), 0)::bigint AS "held"')
  })

  /** Invariant: the next expiry is judged on the caller's clock when given, and on the database clock otherwise. */
  it('judges the next expiry at the instant given, or at the database clock', () => {
    const given = walletOverviewSql({ limit: 1, now: NOW })
    expect(given.values.filter((value) => value instanceof Date)).toEqual([NOW, NOW])
    expect(given.text).toMatch(
      /g\."effectiveAt" <= \(\$\d+::timestamptz AT TIME ZONE 'UTC'\) AND g\."expiresAt" > \(\$\d+::timestamptz AT TIME ZONE 'UTC'\)/
    )
    const own = walletOverviewSql({ limit: 1 })
    expect(own.values.filter((value) => value instanceof Date)).toEqual([])
    expect(own.text).toContain(
      `g."effectiveAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AND g."expiresAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`
    )
  })

  /** Invariant: the grants that count are the ones in effect with something left, earliest end first, whether or not the balance has taken them in yet. */
  it('takes the earliest end among the grants in effect that still have something left', () => {
    const { text } = walletOverviewSql({ limit: 1 })
    expect(text).toContain(`g."type" = 'grant'`)
    expect(text).toContain('r."remaining" > 0 ORDER BY g."expiresAt" LIMIT 1')
    expect(text).toContain('g."expiresAt" > ')
    const lateral = /\(SELECT g\."expiresAt" FROM [\s\S]*?\) nx ON TRUE/.exec(text)?.[0] ?? ''
    expect(lateral).toContain('ORDER BY g."expiresAt" LIMIT 1')
    // No activation predicate: neither the append-time check nor the `activate:` entry look-up.
    expect(lateral).not.toContain('"idempotencyKey"')
    expect(lateral).not.toContain('g."createdAt"')
  })

  /** Invariant: the last movement is the last entry in the order of the entries, nulls last when descending. */
  it('takes the last movement from the end of the entry order', () => {
    expect(walletOverviewSql({ limit: 1 }).text).toContain(
      'WHERE e."walletId" = w."id" ORDER BY e."seq" DESC NULLS LAST, e."createdAt" DESC, e."id" DESC LIMIT 1'
    )
  })
})

describe('mapWalletOverviewRow', () => {
  /** A row maps field for field, and a wallet with no expiry or movement keeps `null`. */
  it('maps a row, keeping null for no expiry and no movement', () => {
    const row: WalletOverviewSqlRow = {
      tenantId: 't1',
      ownerType: 'user',
      ownerId: 'u1',
      balanceNanoUsd: 5n,
      createdAt: NOW,
      heldNanoUsd: 2n,
      nextExpiresAt: null,
      lastMovementAt: null
    }
    expect(mapWalletOverviewRow(row)).toEqual(row)
    const full = { ...row, nextExpiresAt: NOW, lastMovementAt: NOW }
    expect(mapWalletOverviewRow(full)).toEqual(full)
  })
})
