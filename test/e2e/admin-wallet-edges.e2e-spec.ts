/**
 * @fileoverview E2E: edge cases 1, 2, 3, 6 and 22 of the admin wallet reads and actions, against a real PostgreSQL and through the
 * module's own services. A page of exactly `limit` rows ends the listing; entries that share one instant, with and without a sequence,
 * are paged once each in both orders; a row written between two pages neither shifts nor repeats a later page; the usage of an entry is
 * null when its record is gone; and a debit past the balance returns the negative balance it left.
 * @layer test
 */

import { Test } from '@nestjs/testing'
import { BymaxAiTokensModule } from '@bymax-one/nest-ai-tokens'
import type { WalletRef } from '@bymax-one/nest-ai-tokens'
import { BymaxAiTokensAdminModule } from '../../src/admin/admin.module'
import { AiTokensAdminService } from '../../src/admin/admin.service'
import { AiTokensAdminActionsService } from '../../src/admin/actions/admin-actions.service'
import type { WalletEntryView } from '../../src/admin/admin-views.types'
import { grantEntry } from '../contracts/wallet-store.contract'
import { usageRecord } from '../fakes/budget-fixtures'
import { startPostgres, type PostgresFixture } from './harness'

let pg: PostgresFixture
let admin: AiTokensAdminService
let actions: AiTokensAdminActionsService
let close: () => Promise<void>

beforeAll(async () => {
  pg = await startPostgres()
  const moduleRef = await Test.createTestingModule({
    imports: [
      BymaxAiTokensModule.forRoot({
        store: pg.store,
        wallets: { overdraftNanoUsd: 0n },
        scopeResolver: (): never => {
          throw new Error('unused')
        }
      }),
      BymaxAiTokensAdminModule.forRoot()
    ]
  }).compile()
  await moduleRef.init()
  admin = moduleRef.get(AiTokensAdminService)
  actions = moduleRef.get(AiTokensAdminActionsService)
  close = () => moduleRef.close()
}, 180_000)
afterAll(async () => {
  await close()
  await pg.stop()
})

type Order = 'asc' | 'desc'

/** The cursor a page must carry. */
function cursorOf(page: { nextCursor: string | null }): string {
  if (page.nextCursor === null) throw new Error('the page has no next cursor')
  return page.nextCursor
}

/** The admin parameters that name the wallet of `ref`. */
function owned(ref: WalletRef): { tenantId: string; owner: { type: 'user'; id: string } } {
  return { tenantId: ref.tenantId, owner: { type: 'user', id: ref.ownerId } }
}

/** What an entry's reason says, which is how these cases name their rows. */
function labels(items: readonly WalletEntryView[]): (string | null)[] {
  return items.map((item) => item.description)
}

/** Open the wallet of `ref` with no entry, as a ledger that has not been written to since migration 0004 holds it. */
async function openWallet(ref: WalletRef, id: string): Promise<void> {
  await pg.prisma.$executeRawUnsafe(
    `INSERT INTO "ai_wallets" ("id","tenantId","ownerType","ownerId","balanceNanoUsd") VALUES ('${id}','${ref.tenantId}','${ref.ownerType}','${ref.ownerId}',0)`
  )
}

/** Write an entry by hand: `seq` null is a row from before the sequence existed. */
async function rawEntry(
  walletId: string,
  id: string,
  at: string,
  seq: number | null,
  reason: string
): Promise<void> {
  await pg.prisma.$executeRawUnsafe(
    `INSERT INTO "ai_wallet_entries" ("id","walletId","type","amountNanoUsd","idempotencyKey","createdAt","seq","reason")
     VALUES ('${id}','${walletId}','grant',1,'${id}','${at}',${seq === null ? 'NULL' : String(seq)},'${reason}')`
  )
}

describe('edge case 1: a page of exactly limit rows', () => {
  const REF: WalletRef = { tenantId: 'edge1', ownerType: 'user', ownerId: 'u1' }

  /** Invariant: the last page, even when it is full, has no next cursor, and a listing one row longer has one. */
  it('edge 1: returns a null nextCursor for the entries when the last page is exactly full', async () => {
    for (const label of ['e1', 'e2', 'e3']) {
      await pg.store.appendEntry(REF, grantEntry({ idempotencyKey: label, reason: label }))
    }
    const whole = await admin.listWalletEntries({ ...owned(REF), order: 'asc', limit: 3 })
    expect(labels(whole.items)).toEqual(['e1', 'e2', 'e3'])
    expect(whole.nextCursor).toBeNull()

    const first = await admin.listWalletEntries({ ...owned(REF), order: 'asc', limit: 2 })
    expect(labels(first.items)).toEqual(['e1', 'e2'])
    expect(first.nextCursor).not.toBeNull()
    const second = await admin.listWalletEntries({
      ...owned(REF),
      order: 'asc',
      limit: 2,
      cursor: cursorOf(first)
    })
    expect(labels(second.items)).toEqual(['e3'])
    expect(second.nextCursor).toBeNull()
  })

  /** Invariant: the same holds for the wallets of a tenant. */
  it('edge 1: returns a null nextCursor for the wallets when the last page is exactly full', async () => {
    for (const ownerId of ['w1', 'w2', 'w3']) {
      await pg.store.appendEntry(
        { tenantId: 'edge1-wallets', ownerType: 'user', ownerId },
        grantEntry({ idempotencyKey: `grant-${ownerId}` })
      )
    }
    const whole = await admin.listWallets({ tenantId: 'edge1-wallets', limit: 3 })
    expect(whole.items.map((item) => item.owner.id)).toEqual(['w1', 'w2', 'w3'])
    expect(whole.nextCursor).toBeNull()

    const first = await admin.listWallets({ tenantId: 'edge1-wallets', limit: 2 })
    expect(first.items.map((item) => item.owner.id)).toEqual(['w1', 'w2'])
    expect(first.nextCursor).not.toBeNull()
    const second = await admin.listWallets({
      tenantId: 'edge1-wallets',
      limit: 2,
      cursor: cursorOf(first)
    })
    expect(second.items.map((item) => item.owner.id)).toEqual(['w3'])
    expect(second.nextCursor).toBeNull()
  })
})

describe('edge case 2: entries that share one instant', () => {
  const REF: WalletRef = { tenantId: 'edge2', ownerType: 'user', ownerId: 'u1' }
  const AT = '2026-03-01T12:00:00.000Z'

  beforeAll(async () => {
    await openWallet(REF, 'edge2-w')
    // Five rows from before the sequence and four after it, all stamped with the same instant. The ids of the sequenced rows run against
    // their sequence, so an order that fell back on the id alone would put them wrong.
    for (const letter of ['a', 'b', 'c', 'd', 'e']) {
      await rawEntry('edge2-w', `old-${letter}`, AT, null, `old-${letter}`)
    }
    for (const [index, seq] of [1, 2, 3, 4].entries()) {
      await rawEntry('edge2-w', `new-${String(9 - index)}`, AT, seq, `seq-${String(seq)}`)
    }
  })

  const ASC = ['old-a', 'old-b', 'old-c', 'old-d', 'old-e', 'seq-1', 'seq-2', 'seq-3', 'seq-4']

  /** Every page of `size` rows, resumed from the cursor of the one before. */
  async function walk(order: Order, size: number): Promise<(string | null)[]> {
    const seen: (string | null)[] = []
    let cursor: string | undefined
    for (let pages = 0; pages < 20; pages += 1) {
      const page = await admin.listWalletEntries({
        ...owned(REF),
        order,
        limit: size,
        ...(cursor === undefined ? {} : { cursor })
      })
      seen.push(...labels(page.items))
      if (page.nextCursor === null) return seen
      cursor = page.nextCursor
    }
    throw new Error('the listing did not end')
  }

  /** Invariant: with a page smaller than the group, each row is read once and the order is the one the wallet gives, in both directions. */
  it.each([
    ['asc', 2],
    ['asc', 4],
    ['desc', 2],
    ['desc', 4]
  ] as const)('edge 2: pages %s at size %i without a repeat or a gap', async (order, size) => {
    const expected = order === 'asc' ? ASC : [...ASC].reverse()
    await expect(walk(order, size)).resolves.toEqual(expected)
  })
})

describe('edge case 3: rows written while a caller pages', () => {
  /** Invariant: after the first page a row that sorts before the cursor never appears, and a row that sorts after it appears once. */
  it.each([
    ['asc', ['e3', 'e4', 'e5', 'e6', 'new-after']],
    ['desc', ['e4', 'e3', 'e2', 'e1', 'legacy-before']]
  ] as const)(
    'edge 3: a row written between two %s pages shifts nothing',
    async (order, expectedRest) => {
      const ref: WalletRef = { tenantId: 'edge3', ownerType: 'user', ownerId: `u-${order}` }
      for (const label of ['e1', 'e2', 'e3', 'e4', 'e5', 'e6']) {
        await pg.store.appendEntry(ref, grantEntry({ idempotencyKey: label, reason: label }))
      }
      const first = await admin.listWalletEntries({ ...owned(ref), order, limit: 2 })
      expect(labels(first.items)).toEqual(order === 'asc' ? ['e1', 'e2'] : ['e6', 'e5'])

      // One row that sorts before the cursor in ascending order and after it in descending order (no sequence), and one that sorts the other way (a new sequence).
      const wallet = await pg.store.getWallet(ref)
      await rawEntry(
        wallet?.id ?? '',
        `legacy-${order}`,
        '2020-01-01T00:00:00.000Z',
        null,
        'legacy-before'
      )
      await pg.store.appendEntry(ref, grantEntry({ idempotencyKey: 'late', reason: 'new-after' }))

      const rest: (string | null)[] = []
      let cursor = first.nextCursor
      while (cursor !== null) {
        const page = await admin.listWalletEntries({ ...owned(ref), order, limit: 2, cursor })
        rest.push(...labels(page.items))
        cursor = page.nextCursor
      }
      expect(rest).toEqual(expectedRest)
      expect(new Set(rest).size).toBe(rest.length)
    }
  )
})

describe('edge case 6: the usage of an entry whose record is gone', () => {
  const REF: WalletRef = { tenantId: 'edge6', ownerType: 'user', ownerId: 'u1' }

  /** Invariant: an entry that names a record which does not exist (no foreign key ties the two) has no usage, and its neighbours keep theirs. */
  it('edge 6: gives usage null for an id that never existed and for a record deleted afterwards', async () => {
    const kept = await pg.store.append(
      usageRecord({ tenantId: 'edge6', feature: 'kept', idempotencyKey: 'u-kept' }),
      'hash'
    )
    const doomed = await pg.store.append(
      usageRecord({ tenantId: 'edge6', feature: 'doomed', idempotencyKey: 'u-doomed' }),
      'hash'
    )
    await pg.store.appendEntry(
      REF,
      grantEntry({ idempotencyKey: 'x-kept', reason: 'kept', usageRecordId: kept.id })
    )
    await pg.store.appendEntry(
      REF,
      grantEntry({ idempotencyKey: 'x-doomed', reason: 'doomed', usageRecordId: doomed.id })
    )
    await pg.store.appendEntry(
      REF,
      grantEntry({ idempotencyKey: 'x-never', reason: 'never', usageRecordId: 'no-such-record' })
    )
    await pg.prisma.$executeRawUnsafe(`DELETE FROM "ai_usage_records" WHERE "id" = '${doomed.id}'`)

    const page = await admin.listWalletEntries({ ...owned(REF), order: 'asc', limit: 10 })
    const usageOf = (reason: string): unknown =>
      page.items.find((item) => item.description === reason)?.usage
    expect(usageOf('kept')).toMatchObject({ recordId: kept.id, feature: 'kept' })
    expect(usageOf('doomed')).toBeNull()
    expect(usageOf('never')).toBeNull()
    expect(page.items).toHaveLength(3)
  })
})

describe('edge case 22: a debit larger than the balance', () => {
  /** Invariant: the correction is written and the view it returns shows the exact negative balance it left. */
  it('edge 22: returns the negative balanceAfterNanoUsd of the entry it wrote', async () => {
    const owner = { type: 'user' as const, id: 'u22' }
    const base = { tenantId: 'edge22', owner, actor: 'op-1' }
    await actions.grantCredits({
      ...base,
      amount: { nanoUsd: '1000000' },
      reason: 'seed',
      idempotencyKey: 'g-22'
    })
    const view = await actions.adjustBalance({
      ...base,
      amount: { nanoUsd: '-2500000' },
      reason: 'correction',
      idempotencyKey: 'a-22'
    })
    expect(view).toMatchObject({
      kind: 'adjustment',
      amountNanoUsd: '-2500000',
      balanceAfterNanoUsd: '-1500000'
    })
    const page = await admin.listWalletEntries({
      tenantId: 'edge22',
      owner,
      order: 'desc',
      limit: 1
    })
    expect(page.items[0]).toEqual(view)
    const wallet = await pg.store.getWallet({
      tenantId: 'edge22',
      ownerType: 'user',
      ownerId: 'u22'
    })
    expect(wallet?.balanceNanoUsd).toBe(-1_500_000n)
  })
})
