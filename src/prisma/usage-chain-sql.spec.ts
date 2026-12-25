/**
 * @fileoverview The statement of the chain tail: the tenant bound as a value in both places it is named, the tail found by the links of
 * the chain, and the newest tail taken with ties broken by id.
 * @layer prisma
 */

import { lastHashSql } from './usage-chain-sql'

describe('lastHashSql', () => {
  /** Invariant: the tenant reaches the database as a bound value, twice, and never as text. */
  it('binds the tenant in the outer read and in the successor test', () => {
    const { text, values } = lastHashSql('tenant-a')
    expect(values).toEqual(['tenant-a', 'tenant-a'])
    expect(text).not.toContain('tenant-a')
    expect(text).toContain('r."tenantId" = $1')
    expect(text).toContain('n."tenantId" = $2')
  })

  /** Invariant: the tail is the row no other row names as its predecessor, and a forked chain gives its newest tail, ties by id. */
  it('finds the tail by the links and orders the tails newest first, then by id', () => {
    const { text } = lastHashSql('t')
    expect(text).toContain('r."hash" IS NOT NULL')
    expect(text).toContain('NOT EXISTS')
    expect(text).toContain('n."prevHash" = r."hash"')
    expect(text).toContain('ORDER BY r."createdAt" DESC, r."id" DESC LIMIT 1')
  })
})
