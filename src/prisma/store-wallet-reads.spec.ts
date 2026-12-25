/**
 * @fileoverview The three optional reads of the PostgreSQL store that serve the admin screens: a usage record by id within a tenant, the
 * amount an owner has held, and a page of entries with their usage. Each is driven through a fake client that records the statement and
 * answers with the rows the database would.
 * @layer prisma
 */

import { bareUsageRow, entryRow } from '../../test/fakes/prisma-rows'
import { PrismaAiTokensStore } from './index'
import type { PrismaRawClient } from './raw-client'
import { budgetsByTenantSql } from './budget-list-sql'
import { walletEntriesAfterSql, walletHeldSql } from './wallet-reads-sql'
import { walletOverviewSql } from './wallet-overview-sql'

const REF = { tenantId: 't1', ownerType: 'user', ownerId: 'u1' } as const

/** A client that answers every query with `rows` and records the text and values it was sent. */
function clientAnswering(rows: unknown): {
  client: PrismaRawClient
  sent: { text: string; values: unknown[] }[]
} {
  const sent: { text: string; values: unknown[] }[] = []
  const client = {
    $queryRawUnsafe: (text: string, ...values: unknown[]): Promise<unknown> => {
      sent.push({ text, values })
      return Promise.resolve(rows)
    },
    $executeRawUnsafe: (): Promise<number> => Promise.resolve(0),
    $transaction: (): Promise<never> => Promise.reject(new Error('no transaction expected'))
  } as PrismaRawClient
  return { client, sent }
}

describe('findByIdForTenant', () => {
  /** Invariant: the tenant is a condition of the statement, so another tenant's record is never read. */
  it('selects by tenant and id and maps the row', async () => {
    const { client, sent } = clientAnswering([bareUsageRow()])
    const record = await new PrismaAiTokensStore(client).findByIdForTenant('t1', 'r1')
    expect(record).not.toBeNull()
    expect(sent[0]?.text).toContain('"tenantId" = $1 AND "id" = $2 LIMIT 1')
    expect(sent[0]?.values).toEqual(['t1', 'r1'])
  })

  /** No row is no record. */
  it('answers null when nothing matches', async () => {
    const { client } = clientAnswering([])
    await expect(new PrismaAiTokensStore(client).findByIdForTenant('t1', 'r1')).resolves.toBeNull()
  })
})

describe('heldFor', () => {
  /** Invariant: the answer is the statement's own figures, with a count as a number. */
  it('sends the held statement and returns its figures', async () => {
    const { client, sent } = clientAnswering([{ nanoUsd: 9n, count: 2 }])
    await expect(new PrismaAiTokensStore(client).heldFor(REF)).resolves.toEqual({
      nanoUsd: 9n,
      count: 2
    })
    expect(sent[0]?.text).toBe(walletHeldSql(REF).text)
    expect(sent[0]?.values).toEqual(['t1', 'user', 'u1'])
  })

  /** An owner with no hold gets no row back, which is nothing held. */
  it('answers nothing held when the statement returns no row', async () => {
    const { client } = clientAnswering([])
    await expect(new PrismaAiTokensStore(client).heldFor(REF)).resolves.toEqual({
      nanoUsd: 0n,
      count: 0
    })
  })
})

describe('listEntriesAfter', () => {
  /** Invariant: the page is the statement of the query, and each row comes back as an entry with its usage. */
  it('sends the page statement and maps each row to an entry and its usage', async () => {
    const row = {
      ...entryRow(),
      usageRowId: null,
      usageFeature: null,
      usageProvider: null,
      usageModel: null,
      usageOperation: null,
      usageTotalTokens: null
    }
    const { client, sent } = clientAnswering([row])
    const query = { order: 'desc', limit: 5 } as const
    const page = await new PrismaAiTokensStore(client).listEntriesAfter(REF, query)
    expect(sent[0]?.text).toBe(walletEntriesAfterSql(REF, query).text)
    expect(page).toHaveLength(1)
    expect(page[0]?.usage).toBeNull()
    expect(page[0]?.entry.id).toBe(row.id)
  })
})

describe('listWallets and listByTenant', () => {
  const NOW = new Date('2026-12-24T00:00:00.000Z')

  /** Invariant: the store sends the statement of the query and maps each row it gets. */
  it('listWallets sends the overview statement and maps the rows', async () => {
    const row = {
      tenantId: 't1',
      ownerType: 'user',
      ownerId: 'u1',
      balanceNanoUsd: 5n,
      createdAt: NOW,
      heldNanoUsd: 1n,
      nextExpiresAt: null,
      lastMovementAt: NOW
    }
    const { client, sent } = clientAnswering([row])
    const query = { tenantId: 't1', limit: 3, now: NOW }
    await expect(new PrismaAiTokensStore(client).listWallets(query)).resolves.toEqual([row])
    expect(sent[0]?.text).toBe(walletOverviewSql(query).text)
    expect(sent[0]?.values.slice(0, 2)).toEqual(['t1', 3])
    expect(sent[0]?.values.filter((v) => v === NOW.toISOString())).toHaveLength(2)
  })

  /** Invariant: the store sends the statement of the query and maps each budget row. */
  it('listByTenant sends the budget statement and maps the rows', async () => {
    const { client, sent } = clientAnswering([])
    const query = { tenantId: 't1', includeExpired: false, now: NOW, limit: 3 }
    await expect(new PrismaAiTokensStore(client).listByTenant(query)).resolves.toEqual([])
    expect(sent[0]?.text).toBe(budgetsByTenantSql(query).text)
  })
})
