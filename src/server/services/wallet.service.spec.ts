/**
 * @fileoverview The wallet service: balances, grants, debits, refunds, adjustments, listings and the mapping of store failures to
 * the typed errors a caller sees.
 * @layer server
 */

import type { WalletRef } from '../../shared'
import { AiTokensException } from '../errors'
import { LedgerIdempotencyConflict } from './ledger-idempotency-conflict'
import { WalletService } from './wallet.service'
import { InMemoryWalletStore } from '../../../test/fakes/in-memory-wallet-store'
import {
  OPTIONS,
  REF,
  expectRejectCode,
  makeService,
  throwingStore
} from '../../../test/fakes/wallet-service-fixtures'

describe('WalletService', () => {
  /** getBalance reports the materialized balance and its credits; a missing wallet is zero. */
  it('reports balance and credits, zero for a missing wallet', async () => {
    const { service } = makeService()
    expect(await service.getBalance(REF)).toEqual({ nanoUsd: 0n, credits: 0 })
    await service.grant(REF, {
      amountNanoUsd: 2_500_000_000n,
      idempotencyKey: 'g1',
      reason: 'seed'
    })
    expect(await service.getBalance(REF)).toEqual({ nanoUsd: 2_500_000_000n, credits: 2.5 })
  })

  /** grant appends a credit and emits wallet.granted + audit (with the expiresAt payload field). */
  it('grants credits and emits granted + audit', async () => {
    const { service, granted, audits } = makeService()
    const expiresAt = new Date('2027-01-01T00:00:00.000Z')
    const entry = await service.grant(REF, {
      amountNanoUsd: 1_000_000_000n,
      expiresAt,
      idempotencyKey: 'g1',
      reason: 'promo'
    })
    expect(entry.type).toBe('grant')
    expect(granted).toEqual([
      { walletId: entry.walletId, entryId: entry.id, amountNanoUsd: 1_000_000_000n, expiresAt }
    ])
    expect(audits.map((a) => a.action)).toContain('ai_tokens.wallet.granted')
  })

  /** grant rejects a non-positive amount. */
  it('rejects a non-positive grant', async () => {
    const { service } = makeService()
    await expectRejectCode(
      service.grant(REF, { amountNanoUsd: 0n, idempotencyKey: 'g0', reason: 'x' }),
      'AI_TOKENS_INVALID_CONFIG'
    )
  })

  /** debit reserves atomically and links a usageRecordId; the balance drops by the cost. */
  it('debits against a granted balance', async () => {
    const { service } = makeService()
    await service.grant(REF, {
      amountNanoUsd: 1_000_000_000n,
      idempotencyKey: 'g1',
      reason: 'seed'
    })
    const debit = await service.debit(REF, {
      amountNanoUsd: 400_000_000n,
      usageRecordId: 'ur1',
      idempotencyKey: 'd1'
    })
    expect(debit.amountNanoUsd).toBe(-400_000_000n)
    expect(debit.usageRecordId).toBe('ur1')
    expect((await service.getBalance(REF)).nanoUsd).toBe(600_000_000n)
  })

  /** A non-usage debit is allowed when it carries a reason (the voucher-reservation path). */
  it('debits a non-usage reservation with a reason', async () => {
    const { service } = makeService()
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'g1', reason: 'seed' })
    const debit = await service.debit(REF, {
      amountNanoUsd: 40n,
      idempotencyKey: 'd1',
      reason: 'voucher hold'
    })
    expect(debit.reason).toBe('voucher hold')
  })

  /** A debit with neither usageRecordId nor reason is a validation error. */
  it('rejects a debit missing both usageRecordId and reason', async () => {
    const { service } = makeService()
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'g1', reason: 'seed' })
    await expectRejectCode(
      service.debit(REF, { amountNanoUsd: 10n, idempotencyKey: 'd1' }),
      'AI_TOKENS_INVALID_CONFIG'
    )
  })

  /** A non-positive debit is a validation error. */
  it('rejects a non-positive debit', async () => {
    const { service } = makeService()
    await expectRejectCode(
      service.debit(REF, { amountNanoUsd: 0n, idempotencyKey: 'd1', reason: 'x' }),
      'AI_TOKENS_INVALID_CONFIG'
    )
  })

  /** A debit that exhausts the balance emits wallet.depleted. */
  it('emits depleted when a debit hits zero', async () => {
    const { service, depleted } = makeService()
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'g1', reason: 'seed' })
    await service.debit(REF, { amountNanoUsd: 100n, idempotencyKey: 'd1', reason: 'drain' })
    expect(depleted).toHaveLength(1)
    const event = depleted[0] as { walletId: string; balanceNanoUsd: bigint }
    expect(typeof event.walletId).toBe('string')
    expect(event.balanceNanoUsd).toBe(0n)
  })

  /** A partial debit leaving a positive balance does NOT emit depleted — kills CE→true on the whole guard condition. */
  it('does not emit depleted when the balance remains positive', async () => {
    const { service, depleted } = makeService()
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'g1', reason: 'seed' })
    await service.debit(REF, { amountNanoUsd: 40n, idempotencyKey: 'd1', reason: 'partial' })
    expect(depleted).toHaveLength(0)
    expect((await service.getBalance(REF)).nanoUsd).toBe(60n)
  })

  /** A debit leaving exactly balance=0 DOES emit depleted — kills EQ mutation (<= → <). */
  it('emits depleted when the balance lands exactly at zero', async () => {
    const { service, depleted } = makeService()
    await service.grant(REF, { amountNanoUsd: 50n, idempotencyKey: 'g1', reason: 'seed' })
    await service.debit(REF, { amountNanoUsd: 50n, idempotencyKey: 'd1', reason: 'drain-exact' })
    expect(depleted).toHaveLength(1)
    const event = depleted[0] as { balanceNanoUsd: bigint }
    expect(event.balanceNanoUsd).toBe(0n)
  })

  /** A debit beyond the balance (no overdraft) throws insufficient credits. */
  it('throws insufficient credits past the balance', async () => {
    const { service } = makeService()
    await service.grant(REF, { amountNanoUsd: 50n, idempotencyKey: 'g1', reason: 'seed' })
    await expectRejectCode(
      service.debit(REF, { amountNanoUsd: 80n, idempotencyKey: 'd1', reason: 'over' }),
      'AI_TOKENS_INSUFFICIENT_CREDITS'
    )
  })

  /** A debit against a nonexistent wallet is insufficient credits (§9.1). */
  it('throws insufficient credits for a nonexistent wallet', async () => {
    const { service } = makeService()
    await expectRejectCode(
      service.debit(REF, { amountNanoUsd: 10n, idempotencyKey: 'd1', reason: 'x' }),
      'AI_TOKENS_INSUFFICIENT_CREDITS'
    )
  })

  /** Overdraft lets the balance reach exactly -overdraft. */
  it('honors the configured overdraft', async () => {
    const { service } = makeService({ options: { overdraftNanoUsd: 50n } })
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'g1', reason: 'seed' })
    await service.debit(REF, { amountNanoUsd: 150n, idempotencyKey: 'd1', reason: 'overdraw' })
    expect((await service.getBalance(REF)).nanoUsd).toBe(-50n)
  })

  /** refund appends a credit; the balance returns to the pre-debit value. */
  it('refunds a debit', async () => {
    const { service } = makeService()
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'g1', reason: 'seed' })
    await service.debit(REF, { amountNanoUsd: 40n, usageRecordId: 'ur1', idempotencyKey: 'd1' })
    const refund = await service.refund(REF, {
      amountNanoUsd: 40n,
      usageRecordId: 'ur1',
      idempotencyKey: 'r1',
      reason: 'refund'
    })
    expect(refund.type).toBe('refund')
    // Kills CE→false and EqualityOperator on the usageRecordId conditional spread:
    expect(refund.usageRecordId).toBe('ur1')
    expect((await service.getBalance(REF)).nanoUsd).toBe(100n)
  })

  /** refund rejects a non-positive amount. */
  it('rejects a non-positive refund', async () => {
    const { service } = makeService()
    await expectRejectCode(
      service.refund(REF, { amountNanoUsd: 0n, idempotencyKey: 'r1', reason: 'x' }),
      'AI_TOKENS_INVALID_CONFIG'
    )
  })

  /** An entry key in the namespace the store keeps for itself (activation and expiry keys) is refused with a typed configuration error, whatever the operation. */
  it.each([
    [
      'grant',
      (key: string, service: WalletService) =>
        service.grant(REF, { amountNanoUsd: 10n, idempotencyKey: key, reason: 'x' })
    ],
    [
      'refund',
      (key: string, service: WalletService) =>
        service.refund(REF, { amountNanoUsd: 10n, idempotencyKey: key, reason: 'x' })
    ],
    [
      'adjust',
      (key: string, service: WalletService) =>
        service.adjust(REF, { amountNanoUsd: 10n, idempotencyKey: key, reason: 'x' })
    ],
    [
      'debit',
      (key: string, service: WalletService) =>
        service.debit(REF, { amountNanoUsd: 1n, idempotencyKey: key, reason: 'x' })
    ]
  ])('refuses a %s whose key is in the store namespace', async (_name, call) => {
    const { service } = makeService()
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'base', reason: 'seed' })

    await expectRejectCode(call('activate:grant-1', service), 'AI_TOKENS_INVALID_CONFIG')
    await expectRejectCode(call('expiry:grant-1', service), 'AI_TOKENS_INVALID_CONFIG')
    expect((await service.getBalance(REF)).nanoUsd).toBe(100n)
  })

  /** adjust applies a signed correction and emits audit. */
  it('adjusts and emits audit', async () => {
    const { service, audits } = makeService()
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'g1', reason: 'seed' })
    const entry = await service.adjust(REF, {
      amountNanoUsd: -30n,
      idempotencyKey: 'a1',
      reason: 'correction'
    })
    expect(entry.amountNanoUsd).toBe(-30n)
    expect((await service.getBalance(REF)).nanoUsd).toBe(70n)
    expect(audits.map((a) => a.action)).toContain('ai_tokens.wallet.adjusted')
  })

  /** A positive adjustment auto-creates the wallet. */
  it('auto-creates the wallet on a positive adjustment', async () => {
    const { service } = makeService()
    await service.adjust(REF, { amountNanoUsd: 500n, idempotencyKey: 'a1', reason: 'seed' })
    expect((await service.getBalance(REF)).nanoUsd).toBe(500n)
  })

  /** adjust rejects a zero amount. */
  it('rejects a zero adjustment', async () => {
    const { service } = makeService()
    await expectRejectCode(
      service.adjust(REF, { amountNanoUsd: 0n, idempotencyKey: 'a1', reason: 'x' }),
      'AI_TOKENS_INVALID_CONFIG'
    )
  })

  /** getEntries paginates and filters by type. */
  it('lists entries with a type filter', async () => {
    const { service } = makeService()
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'g1', reason: 'seed' })
    await service.debit(REF, { amountNanoUsd: 10n, idempotencyKey: 'd1', reason: 'x' })
    const page = await service.getEntries(REF, { type: 'grant' })
    expect(page.total).toBe(1)
    expect(page.entries[0]?.type).toBe('grant')
    const all = await service.getEntries(REF)
    expect(all.total).toBe(2)
  })

  /** An order other than the two the store knows is refused like any other unknown input, and both known ones are answered. */
  it('refuses a list order other than asc or desc', async () => {
    const { service } = makeService()
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'g1', reason: 'seed' })
    await expectRejectCode(
      service.getEntries(REF, { order: 'sideways' as 'asc' }),
      'AI_TOKENS_INVALID_CONFIG'
    )
    await expectRejectCode(
      service.getEntries(REF, { order: '' as 'asc' }),
      'AI_TOKENS_INVALID_CONFIG'
    )
    expect((await service.getEntries(REF, { order: 'asc' })).total).toBe(1)
    expect((await service.getEntries(REF, { order: 'desc' })).total).toBe(1)
  })

  /** reconcile recomputes the balance and emits audit. */
  it('reconciles and emits audit', async () => {
    const { service, store, audits } = makeService()
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'g1', reason: 'seed' })
    store.forceBalance(REF, 999n)
    const reconciled = await service.reconcile(REF)
    expect(reconciled.nanoUsd).toBe(100n)
    expect(audits.map((a) => a.action)).toContain('ai_tokens.wallet.reconciled')
  })

  /** A grant key reused with a different payload conflicts. */
  it('conflicts on a grant key reuse with a different payload', async () => {
    const { service } = makeService()
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'g1', reason: 'seed' })
    await expectRejectCode(
      service.grant(REF, { amountNanoUsd: 200n, idempotencyKey: 'g1', reason: 'seed' }),
      'AI_TOKENS_IDEMPOTENCY_CONFLICT'
    )
  })

  /** A grant replay with a matching payload returns the stored entry. */
  it('replays a matching grant', async () => {
    const { service } = makeService()
    const first = await service.grant(REF, {
      amountNanoUsd: 100n,
      idempotencyKey: 'g1',
      reason: 'seed'
    })
    const replay = await service.grant(REF, {
      amountNanoUsd: 100n,
      idempotencyKey: 'g1',
      reason: 'seed'
    })
    expect(replay.id).toBe(first.id)
  })

  /** A refund on a nonexistent wallet maps the missing-wallet signal to insufficient credits. */
  it('maps a missing wallet on refund to insufficient credits', async () => {
    const { service } = makeService()
    await expectRejectCode(
      service.refund(REF, { amountNanoUsd: 10n, idempotencyKey: 'r1', reason: 'x' }),
      'AI_TOKENS_INSUFFICIENT_CREDITS'
    )
  })

  /** A store idempotency conflict on a debit maps to the catalog conflict. */
  it('maps a store conflict on debit', async () => {
    const service = new WalletService(
      throwingStore('conditionalDebit', new LedgerIdempotencyConflict('t1', 'd1')),
      OPTIONS
    )
    await expectRejectCode(
      service.debit(REF, { amountNanoUsd: 10n, idempotencyKey: 'd1', reason: 'x' }),
      'AI_TOKENS_IDEMPOTENCY_CONFLICT'
    )
  })

  /** An unknown store failure on appendEntry becomes a store error. */
  it('maps an unknown store failure to a store error', async () => {
    const service = new WalletService(
      throwingStore('appendEntry', new Error('driver down')),
      OPTIONS
    )
    await expectRejectCode(
      service.grant(REF, { amountNanoUsd: 10n, idempotencyKey: 'g1', reason: 'x' }),
      'AI_TOKENS_STORE_ERROR'
    )
  })

  /** A store that cannot be reached is reported as unavailable, 503, with the driver error as the cause. */
  it('maps an unreachable store to the unavailable code', async () => {
    const original = Object.assign(new Error('connect ECONNREFUSED'), {
      name: 'PrismaClientKnownRequestError',
      code: 'ECONNREFUSED'
    })
    const service = new WalletService(throwingStore('appendEntry', original), OPTIONS)
    const error = await service
      .grant(REF, { amountNanoUsd: 10n, idempotencyKey: 'g1', reason: 'x' })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AiTokensException)
    expect((error as AiTokensException).getStatus()).toBe(503)
    expect(
      ((error as AiTokensException).getResponse() as { error: { code: string } }).error.code
    ).toBe('AI_TOKENS_STORE_UNAVAILABLE')
    expect((error as AiTokensException).cause).toBe(original)
  })

  /** A custom store is classified by the same shape rules: a plain error naming a closed connection is unavailable, 503. */
  it('classifies a custom store error by its message', async () => {
    const service = new WalletService(
      throwingStore('appendEntry', new Error('Connection closed')),
      OPTIONS
    )
    const error = await service
      .grant(REF, { amountNanoUsd: 10n, idempotencyKey: 'g1', reason: 'x' })
      .catch((e: unknown) => e)
    expect((error as AiTokensException).getStatus()).toBe(503)
    expect(
      ((error as AiTokensException).getResponse() as { error: { code: string } }).error.code
    ).toBe('AI_TOKENS_STORE_UNAVAILABLE')
  })

  /** An idempotency conflict is decided before availability and keeps its 409, even when the same error carries an availability code. */
  it('keeps a conflict as a conflict', async () => {
    const conflict = Object.assign(new LedgerIdempotencyConflict('t1', 'd1'), {
      code: 'ECONNRESET'
    })
    const service = new WalletService(throwingStore('conditionalDebit', conflict), OPTIONS)
    const error = await service
      .debit(REF, { amountNanoUsd: 10n, idempotencyKey: 'd1', reason: 'x' })
      .catch((e: unknown) => e)
    expect((error as AiTokensException).getStatus()).toBe(409)
  })

  /** The original store failure rides on the store error as its cause, for a server-side log, and never in the body. */
  it('keeps the original store failure as the cause of the store error', async () => {
    const original = new Error('driver down: connect ECONNREFUSED db.internal:5432')
    const service = new WalletService(throwingStore('appendEntry', original), OPTIONS)
    const error = await service
      .grant(REF, { amountNanoUsd: 10n, idempotencyKey: 'g1', reason: 'x' })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AiTokensException)
    expect((error as AiTokensException).cause).toBe(original)
    expect(JSON.stringify((error as AiTokensException).getResponse())).not.toContain('db.internal')
  })

  /** A non-object store throw becomes a store error (guards reject non-objects). */
  it('maps a non-object store throw to a store error', async () => {
    const service = new WalletService(throwingStore('appendEntry', 'boom'), OPTIONS)
    await expectRejectCode(
      service.grant(REF, { amountNanoUsd: 10n, idempotencyKey: 'g1', reason: 'x' }),
      'AI_TOKENS_STORE_ERROR'
    )
  })

  /**
   * A store that throws `null` must be caught as STORE_ERROR — not a TypeError.
   * Kills LogicalOperator (||→&&) and CE→false on `error === null` in isWalletMissing:
   * without the null guard, `null.isWalletMissing` throws a TypeError which is NOT caught
   * and leaks as an unhandled rejection, not a typed AiTokensException.
   */
  it('maps a null store throw to a store error', async () => {
    const service = new WalletService(throwingStore('appendEntry', null), OPTIONS)
    await expectRejectCode(
      service.grant(REF, { amountNanoUsd: 10n, idempotencyKey: 'g1', reason: 'x' }),
      'AI_TOKENS_STORE_ERROR'
    )
  })

  /** A store that already throws an AiTokensException passes it through unchanged. */
  it('passes a store AiTokensException through', async () => {
    const thrown = new AiTokensException('AI_TOKENS_PRICE_NOT_FOUND', undefined, {})
    const service = new WalletService(throwingStore('appendEntry', thrown), OPTIONS)
    await expect(
      service.grant(REF, { amountNanoUsd: 10n, idempotencyKey: 'g1', reason: 'x' })
    ).rejects.toBe(thrown)
  })

  /** A `'key'` owner cannot own a wallet (§9.1). */
  it('rejects a key-scoped owner', async () => {
    const { service } = makeService()
    const keyRef = { tenantId: 't1', ownerType: 'key', ownerId: 'k1' } as unknown as WalletRef
    await expectRejectCode(service.getBalance(keyRef), 'AI_TOKENS_INVALID_CONFIG')
  })

  /** The default no-op hooks let grant/debit/deplete run without a dispatcher. */
  it('runs with default no-op hooks', async () => {
    const store = new InMemoryWalletStore()
    const service = new WalletService(store, OPTIONS)
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'g1', reason: 'seed' })
    await expect(
      service.debit(REF, { amountNanoUsd: 100n, idempotencyKey: 'd1', reason: 'drain' })
    ).resolves.toBeDefined()
  })
})
