/**
 * @fileoverview Unit tests of the refund to a debit's source: the replay judgment, the refusal of a debit the library wrote itself, and the
 * division of the refund over the grants the debit burned. The wallet writes are replaced by recorders; the statements they run are the
 * end-to-end suite's.
 * @layer prisma
 */

import type { NewWalletEntry, WalletEntry } from '../shared'
import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { LedgerIdempotencyConflict } from '../server/services/ledger-idempotency-conflict'
import { WalletMissingError, type WalletEntryRow } from './adapter-sql'
import { SqlExecutor, type RawExecutor } from './raw-client'
import { refundWithin } from './refund-to-source'
import * as split from './refund-split'
import * as writes from './wallet-writes'

jest.mock('./wallet-writes')
jest.mock('./refund-split', () => {
  const actual = jest.requireActual<typeof split>('./refund-split')
  return { splitByWeights: jest.fn(actual.splitByWeights) }
})

const mocked = jest.mocked(writes)
const splitMock = jest.mocked(split)
const NOW = new Date('2026-01-01T00:00:00.000Z')
const REF = { tenantId: 't1', ownerType: 'user', ownerId: 'u1' } as const
const ENTRY: NewWalletEntry = {
  walletId: 'w1',
  type: 'refund',
  amountNanoUsd: 50n,
  priority: 0,
  effectiveAt: NOW,
  idempotencyKey: 'refund:1'
}

/** An executor over a typed raw client whose one statement, the lookup of a prior entry with the key, answers `prior`. */
function executor(prior: WalletEntryRow[]): { tx: SqlExecutor; queries: string[] } {
  const queries: string[] = []
  const raw: RawExecutor = {
    $queryRawUnsafe<T>(query: string): PromiseLike<T> {
      queries.push(query)
      return Promise.resolve(prior as T)
    },
    $executeRawUnsafe: () => Promise.resolve(0)
  }
  return { tx: new SqlExecutor(raw), queries }
}

function row(over: Partial<WalletEntryRow> = {}): WalletEntryRow {
  return {
    id: 'r1',
    walletId: 'w1',
    type: 'refund',
    amountNanoUsd: 50n,
    priority: 0,
    effectiveAt: NOW,
    expiresAt: null,
    usageRecordId: null,
    idempotencyKey: 'refund:1',
    reason: null,
    createdAt: NOW,
    refundsEntryId: 'd1',
    ...over
  }
}

function debit(idempotencyKey = 'caller:1'): WalletEntry {
  return {
    id: 'd1',
    walletId: 'w1',
    type: 'debit',
    amountNanoUsd: -100n,
    priority: 0,
    effectiveAt: NOW,
    idempotencyKey,
    createdAt: NOW
  }
}

beforeEach(() => {
  jest.resetAllMocks()
  splitMock.splitByWeights.mockImplementation(
    jest.requireActual<typeof split>('./refund-split').splitByWeights
  )
  mocked.getWalletWithin.mockResolvedValue({ id: 'w1' } as never)
  mocked.lockedBalance.mockResolvedValue(1000n)
  mocked.sourceDebit.mockResolvedValue(debit())
  mocked.restorableOf.mockResolvedValue({ available: 100n })
  mocked.fundedAllocations.mockResolvedValue([])
  mocked.insertWalletEntry.mockResolvedValue({ ...debit('refund:1'), id: 'new1', type: 'refund' })
})

describe('refundWithin: the wallet and the replay', () => {
  /** A wallet that does not exist cannot take a refund, and nothing is read from it. */
  it('refuses a missing wallet before locking anything', async () => {
    mocked.getWalletWithin.mockResolvedValue(undefined)
    await expect(refundWithin(executor([]).tx, REF, ENTRY, undefined, NOW)).rejects.toBeInstanceOf(
      WalletMissingError
    )
    expect(mocked.lockedBalance).not.toHaveBeenCalled()
  })

  /** The stored row of the same key and the same fields answers the retry; the source is not resolved again. */
  it('answers a replay from the stored row without resolving the source', async () => {
    const { tx, queries } = executor([row()])
    const stored = await refundWithin(tx, REF, ENTRY, undefined, NOW)
    expect(stored).toMatchObject({ id: 'r1', refundsEntryId: 'd1' })
    expect(queries[0]).toContain('"idempotencyKey"')
    expect(mocked.sourceDebit).not.toHaveBeenCalled()
    expect(mocked.insertWalletEntry).not.toHaveBeenCalled()
  })

  /** A retry that names the debit the stored refund restored is still a replay. */
  it('answers a replay that names the same debit', async () => {
    await expect(refundWithin(executor([row()]).tx, REF, ENTRY, 'd1', NOW)).resolves.toMatchObject({
      id: 'r1'
    })
  })

  /** A retry that names another debit is a different call under the same key. */
  it('refuses a replay that names another debit', async () => {
    await expect(refundWithin(executor([row()]).tx, REF, ENTRY, 'd2', NOW)).rejects.toBeInstanceOf(
      LedgerIdempotencyConflict
    )
  })

  /** A plain refund stored under the key is not a refund to a source. */
  it('refuses a key a plain refund already holds', async () => {
    await expect(
      refundWithin(executor([row({ refundsEntryId: null })]).tx, REF, ENTRY, undefined, NOW)
    ).rejects.toBeInstanceOf(LedgerIdempotencyConflict)
  })

  /** The stored fields must match the entry; a different amount under the key is a conflict. */
  it('refuses a stored row whose fields differ', async () => {
    await expect(
      refundWithin(executor([row({ amountNanoUsd: 7n })]).tx, REF, ENTRY, undefined, NOW)
    ).rejects.toBeInstanceOf(LedgerIdempotencyConflict)
  })
})

describe('refundWithin: the source', () => {
  /** A debit the library wrote for a hold or a record is settled by the library, never refunded to its source. */
  it.each(['hold:a', 'record:a'])('refuses the debit %s the library wrote itself', async (key) => {
    mocked.sourceDebit.mockResolvedValue(debit(key))
    const error = await refundWithin(executor([]).tx, REF, ENTRY, undefined, NOW).catch(
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(AiTokensException)
    expect((error as AiTokensException).getResponse()).toMatchObject({
      error: { code: 'AI_TOKENS_INVALID_CONFIG' }
    })
    expect(JSON.stringify((error as AiTokensException).getResponse())).toContain('wrote itself')
    expect(mocked.insertWalletEntry).not.toHaveBeenCalled()
  })

  /** A caller's debit is restorable; the restorable amount is asked for the entry's amount. */
  it('asks what the debit can still restore for the amount of the entry', async () => {
    await refundWithin(executor([]).tx, REF, ENTRY, 'd1', NOW)
    expect(mocked.sourceDebit).toHaveBeenCalledWith(expect.anything(), 'w1', ENTRY, 'd1')
    expect(mocked.restorableOf).toHaveBeenCalledWith(
      expect.anything(),
      'w1',
      expect.objectContaining({ id: 'd1' }),
      50n
    )
  })
})

describe('refundWithin: the restoring entry', () => {
  /** The refund is divided over what each grant can still take, and the rest of the room goes to the unfunded slot. */
  it('divides the refund over the grants by what each can still take and writes the parts', async () => {
    mocked.fundedAllocations.mockResolvedValue([
      { grantEntryId: 'g1', amountNanoUsd: 60n, restored: 0n, priority: 0, expiresAt: null },
      { grantEntryId: 'g2', amountNanoUsd: 40n, restored: 10n, priority: 1, expiresAt: null }
    ])
    const stored = await refundWithin(executor([]).tx, REF, ENTRY, undefined, NOW)
    expect(stored.id).toBe('new1')
    expect(mocked.insertWalletEntry).toHaveBeenCalledWith(
      expect.anything(),
      'w1',
      ENTRY,
      expect.objectContaining({ values: [1050n] }),
      'd1'
    )
    expect(mocked.insertAllocations).toHaveBeenCalledWith(expect.anything(), 'new1', [
      { grantEntryId: 'g1', amountNanoUsd: -30n },
      { grantEntryId: 'g2', amountNanoUsd: -15n }
    ])
    expect(mocked.applyBalanceDelta).toHaveBeenCalledWith(expect.anything(), 'w1', 50n)
    expect(mocked.expireRestoredParts).toHaveBeenCalledWith(
      expect.anything(),
      'w1',
      'new1',
      [
        expect.objectContaining({ grantEntryId: 'g1', part: 30n }),
        expect.objectContaining({ grantEntryId: 'g2', part: 15n })
      ],
      1050n,
      NOW
    )
  })

  /** A grant that is given nothing is not written. */
  it('leaves out a grant whose share is nothing', async () => {
    mocked.fundedAllocations.mockResolvedValue([
      { grantEntryId: 'g1', amountNanoUsd: 60n, restored: 0n, priority: 0, expiresAt: null },
      { grantEntryId: 'g2', amountNanoUsd: 40n, restored: 10n, priority: 1, expiresAt: null }
    ])
    await refundWithin(executor([]).tx, REF, { ...ENTRY, amountNanoUsd: 1n }, undefined, NOW)
    expect(mocked.insertAllocations).toHaveBeenCalledWith(expect.anything(), 'new1', [
      { grantEntryId: 'g1', amountNanoUsd: -1n }
    ])
  })

  /**
   * The parts the entry restores, on the four inputs where a funded grant can lack a share, in order: the
   * unfunded slot is dropped (30, 15 of 30, 15, 5), a zero share is dropped (1 of 1, 0, 0), a funded grant with no share is dropped, and a
   * single funded grant takes its whole share (40 of 40, 10).
   */
  it('leaves out a funded grant that has no share', async () => {
    splitMock.splitByWeights.mockReturnValue([30n])
    mocked.fundedAllocations.mockResolvedValue([
      { grantEntryId: 'g1', amountNanoUsd: 60n, restored: 0n, priority: 0, expiresAt: null },
      { grantEntryId: 'g2', amountNanoUsd: 40n, restored: 10n, priority: 1, expiresAt: null }
    ])
    await refundWithin(executor([]).tx, REF, ENTRY, undefined, NOW)
    expect(mocked.insertAllocations).toHaveBeenCalledWith(expect.anything(), 'new1', [
      { grantEntryId: 'g1', amountNanoUsd: -30n }
    ])
  })

  /** One funded grant and the unfunded slot after it: the grant takes the share the weights give it. */
  it('gives a single funded grant its whole share', async () => {
    mocked.fundedAllocations.mockResolvedValue([
      { grantEntryId: 'g1', amountNanoUsd: 40n, restored: 0n, priority: 0, expiresAt: null }
    ])
    mocked.restorableOf.mockResolvedValue({ available: 50n })
    await refundWithin(executor([]).tx, REF, ENTRY, undefined, NOW)
    expect(mocked.insertAllocations).toHaveBeenCalledWith(expect.anything(), 'new1', [
      { grantEntryId: 'g1', amountNanoUsd: -40n }
    ])
  })

  /** A debit with no funded grant is restored to the balance alone. */
  it('writes no allocation when no grant was burned', async () => {
    await refundWithin(executor([]).tx, REF, ENTRY, undefined, NOW)
    expect(mocked.insertAllocations).toHaveBeenCalledWith(expect.anything(), 'new1', [])
    expect(mocked.expireRestoredParts).toHaveBeenCalledWith(
      expect.anything(),
      'w1',
      'new1',
      [],
      1050n,
      NOW
    )
  })
})
