/**
 * @fileoverview Shared setup of the refund-to-source boundary e2e specs: the PostgreSQL fixture each spec file starts, and the helpers that write
 * the wallets, debits and raw rows the cases read back. The cases live in the `wallet-refund-source-*.e2e-spec.ts` files.
 * @layer test
 */

import type { NewWalletEntry, WalletEntry, WalletRef } from '@bymax-one/nest-ai-tokens/shared'
import { debitEntry, grantEntry } from '../contracts/wallet-store.contract'
import { startPostgres, type PostgresFixture } from './harness'
import { defined } from '../fakes/defined'

/** The PostgreSQL fixture of the spec file that called {@link useBoundaryFixture}; set before its first test runs. */
export let pg: PostgresFixture

/** Start the fixture before the file's tests and stop it after them. */
export function useBoundaryFixture(): void {
  beforeAll(async () => {
    pg = await startPostgres()
  }, 180_000)

  afterAll(async () => {
    await pg.stop()
  })
}

export const FUTURE = new Date('2099-01-01T00:00:00.000Z')
export const REFUSED = 'AI_TOKENS_INVALID_CONFIG'
let counter = 0

/** A wallet ref no other row uses. */
export function freshRef(): WalletRef {
  counter += 1
  return { tenantId: `boundary-${String(counter)}`, ownerType: 'user', ownerId: 'u1' }
}

/** A refund entry for the wallet the store resolves. */
export function refundOf(amount: bigint, key: string, usageRecordId?: string): NewWalletEntry {
  return {
    ...grantEntry({ idempotencyKey: key }),
    type: 'refund',
    amountNanoUsd: amount,
    ...(usageRecordId === undefined ? {} : { usageRecordId })
  }
}

/** The body a rejection carries, as one string, or `resolved` when the call did not reject. */
export async function bodyOf(call: Promise<unknown>): Promise<string> {
  const error: unknown = await call.then(
    () => 'resolved',
    (failure: unknown) => failure
  )
  if (error === 'resolved') return 'resolved'
  const body = (error as { getResponse?: () => unknown }).getResponse?.()
  return body === undefined ? String(error) : JSON.stringify(body)
}

/** The grants a debit or refund is allocated to, by grant id, as the table stores them. */
export async function allocationsOf(entryId: string): Promise<Record<string, bigint>> {
  const rows = await pg.prisma.$queryRawUnsafe<{ grantEntryId: string; amountNanoUsd: bigint }[]>(
    `SELECT "grantEntryId", "amountNanoUsd" FROM "ai_wallet_debit_allocations" WHERE "debitEntryId" = '${entryId}'`
  )
  return Object.fromEntries(rows.map((row) => [row.grantEntryId, row.amountNanoUsd]))
}

/** Insert a row the store's own writers would not produce (no sequence, a chosen id or time). */
export async function rawEntry(
  walletId: string,
  fields: {
    id: string
    type: string
    amount: bigint
    key: string
    createdAt?: string
    usage?: string
    refundsEntryId?: string
    priority?: number
  }
): Promise<void> {
  await pg.prisma.$executeRawUnsafe(
    `INSERT INTO "ai_wallet_entries" ("id","walletId","type","amountNanoUsd","priority","effectiveAt","usageRecordId","idempotencyKey","createdAt","refundsEntryId")
     VALUES ('${fields.id}','${walletId}','${fields.type}',${String(fields.amount)},${String(fields.priority ?? 0)},'2020-01-01T00:00:00.000Z',${fields.usage === undefined ? 'NULL' : `'${fields.usage}'`},'${fields.key}','${fields.createdAt ?? '2020-01-01T00:00:00.000Z'}',${fields.refundsEntryId === undefined ? 'NULL' : `'${fields.refundsEntryId}'`})`
  )
}

/** A wallet holding one grant of `amount`, and a debit of `spend` against it carrying `usage`; the wallet id, grant and debit are handed back. */
export async function debited(
  ref: WalletRef,
  spend: bigint,
  usage: string,
  amount = spend
): Promise<{ walletId: string; grant: WalletEntry; debit: WalletEntry }> {
  const grant = await pg.store.appendEntry(
    ref,
    grantEntry({ idempotencyKey: 'g', amountNanoUsd: amount, expiresAt: FUTURE })
  )
  const debit = defined(
    await pg.store.conditionalDebit(
      ref,
      debitEntry(spend, { idempotencyKey: `d-${usage}`, usageRecordId: usage }),
      0n
    )
  )
  return { walletId: grant.walletId, grant, debit }
}

/** The wallet column as the table holds it, bypassing the store. */
export async function balanceColumn(walletId: string): Promise<bigint> {
  const rows = await pg.prisma.$queryRawUnsafe<{ balanceNanoUsd: bigint }[]>(
    `SELECT "balanceNanoUsd" FROM "ai_wallets" WHERE "id" = '${walletId}'`
  )
  return defined(rows[0]).balanceNanoUsd
}
