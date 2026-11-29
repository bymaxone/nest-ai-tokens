/**
 * @fileoverview An in-memory {@link IWalletStore} for tests — a faithful stand-in
 * for the Prisma wallet half: auto-create on first grant/positive adjust, per-wallet
 * idempotency on `(walletId, idempotencyKey)` (replay on a matching entry-payload
 * hash, {@link LedgerIdempotencyConflict} on a mismatch), a materialized balance
 * kept as the signed sum of every entry, an atomic conditional debit that reserves
 * against that balance in one synchronous critical section (no read-check-write
 * gap — the fake models the §9.4 conditional `UPDATE`), grant burn-down with a
 * persisted allocation trail and lazy expiry entries, and reconciliation. Lives
 * under `test/` so it is not collected for coverage.
 *
 * Balance model (single source of truth = the entries, §9.4): the materialized
 * column equals the signed sum of every entry, with a grant counted once it is
 * CREDITED: when it was due as it was appended (its `effectiveAt` and `expiresAt`
 * against the store's own clock), or when an `adjustment` entry keyed
 * `activate:<grantId>` credited it later. The conditional debit and `reconcile`
 * first activate every due, uncredited, unexpired grant, then sweep expired credited
 * grants (writing their `expiry` entries), so the column agrees with the clock
 * before the atomic reserve.
 * @layer test
 */

import { randomUUID } from 'node:crypto'
import type { NewWalletEntry, Wallet, WalletEntry, WalletRef } from '@bymax-one/nest-ai-tokens/shared'
import { deriveIdempotencyKey } from '@bymax-one/nest-ai-tokens/shared'
import type {
  AppendEntryOptions,
  IWalletStore,
  OpenGrant,
  RefundToSourceInput,
  WalletBalanceBreakdown,
  WalletDebit,
  WalletDebitQuery,
  WalletEntryFilter,
  WalletEntryPage,
} from '@bymax-one/nest-ai-tokens'
import { LedgerIdempotencyConflict } from '../../src/server/services/ledger-idempotency-conflict'
import { AiTokensException } from '../../src/server/errors'
import { EXPIRY_KEY_PREFIX, RESERVED_KEY_REASON, activationKey, expiryKey, isReservedWalletKey } from '../../src/server/utils/wallet-keys'
import { defined } from './defined'

/** Run `body` now and hand back its result as a promise, so that a throw inside it becomes a rejection. */
function settle<T>(body: () => T): Promise<T> {
  return new Promise((resolve) => {
    resolve(body())
  })
}

/** A persisted debit→grant allocation (the audit trail of §9.3). */
export interface WalletAllocation {
  debitEntryId: string
  grantEntryId: string
  amountNanoUsd: bigint
}

/** The grant burn order the store applies inside {@link InMemoryWalletStore.conditionalDebit}. */
export type BurnOrder = 'expiry' | 'priority' | 'fifo'

/** Construction options for the in-memory wallet store. */
export interface InMemoryWalletStoreOptions {
  /** Grant burn order for debit allocation. Default `'expiry'`. */
  burnOrder?: BurnOrder
  /** Injected clock; defaults to the real wall clock. */
  now?: () => Date
}

/** Refuse a caller's entry whose key is in the namespace the store writes for itself. */
function assertCallerKey(idempotencyKey: string): void {
  if (isReservedWalletKey(idempotencyKey)) throw new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, { reason: RESERVED_KEY_REASON })
}

/** A Map-backed materialized-balance wallet store for unit/contract tests. */
export class InMemoryWalletStore implements IWalletStore {
  /** Wallets keyed by `tenantId|ownerType|ownerId`. */
  private readonly wallets = new Map<string, Wallet>()
  /** Entries keyed by wallet id, in append order. */
  private readonly entries = new Map<string, WalletEntry[]>()
  /** Replay map keyed by `walletId|idempotencyKey` → the stored entry and its payload hash. */
  private readonly idempotency = new Map<string, { entry: WalletEntry; hash: string }>()
  /** Allocations keyed by the consuming entry id (a debit or an expiry entry). */
  private readonly allocations = new Map<string, WalletAllocation[]>()
  /** The last sequence handed out per wallet id: assigned inside the synchronous insert, so it is the commit order. */
  private readonly sequences = new Map<string, bigint>()
  private readonly burnOrder: BurnOrder
  private readonly now: () => Date

  constructor(options: InMemoryWalletStoreOptions = {}) {
    this.burnOrder = options.burnOrder ?? 'expiry'
    this.now = options.now ?? ((): Date => new Date())
  }

  /** Compose the wallet map key. */
  private static keyOf(ref: WalletRef): string {
    return `${ref.tenantId}|${ref.ownerType}|${ref.ownerId}`
  }

  /** Compose the per-wallet replay key. */
  private static replayKey(walletId: string, idempotencyKey: string): string {
    return `${walletId}|${idempotencyKey}`
  }

  /**
   * The content hash that tells a matching replay apart from a genuine conflict.
   * It covers only the stable business payload of an entry — amount, priority,
   * expiry, usage link, and reason. `effectiveAt` is EXCLUDED: the service defaults
   * it to the wall clock at call time, so including it would make a retry of the
   * same logical grant/debit hash differently and spuriously conflict. This mirrors
   * the ledger payload hash, which likewise excludes generated timestamps.
   */
  private static hashOf(entry: NewWalletEntry, source = false): string {
    return deriveIdempotencyKey({
      source,
      type: entry.type,
      amountNanoUsd: entry.amountNanoUsd,
      priority: entry.priority,
      expiresAt: entry.expiresAt,
      usageRecordId: entry.usageRecordId,
      reason: entry.reason,
    })
  }

  getWallet(ref: WalletRef): Promise<Wallet | null> {
    return Promise.resolve(this.wallets.get(InMemoryWalletStore.keyOf(ref)) ?? null)
  }

  // Settled so a conflict throw surfaces as a rejected promise; the body stays synchronous (atomic).
  appendEntry(
    ref: WalletRef,
    entry: NewWalletEntry,
    allocations: { grantEntryId: string; amountNanoUsd: bigint }[] = [],
    options?: AppendEntryOptions,
  ): Promise<WalletEntry> {
    return settle(() => {
      assertCallerKey(entry.idempotencyKey)
      const autoCreate = entry.type === 'grant' || (entry.type === 'adjustment' && entry.amountNanoUsd > 0n)
      const wallet = this.resolveWallet(ref, autoCreate)
      if (wallet === null) throw new WalletMissingError()
      const replay = this.replayOrConflict(ref, wallet, entry)
      if (replay !== null) return replay
      const at = this.now()
      const due = options?.effectiveAtDefaulted === true && at < entry.effectiveAt ? { ...entry, effectiveAt: at } : entry
      return this.insert(wallet, due, allocations)
    })
  }

  // Settled so a conflict throw surfaces as a rejected promise; the reserve critical section below stays synchronous (atomic).
  conditionalDebit(ref: WalletRef, entry: NewWalletEntry, overdraftNanoUsd: bigint, now?: Date): Promise<WalletEntry | null> {
    return settle(() => {
      assertCallerKey(entry.idempotencyKey)
      const at = now ?? this.now()
      const wallet = this.wallets.get(InMemoryWalletStore.keyOf(ref))
      if (wallet === undefined) return null
      const replay = this.replayOrConflict(ref, wallet, entry)
      if (replay !== null) return replay
      // Critical section — synchronous, no await: the fake's model of the atomic §9.4
      // conditional UPDATE. Due grants are credited and expired grants swept first so the
      // materialized column reflects only spendable credit before the reserve is checked.
      this.activateDueGrants(wallet, at)
      this.sweepExpiredGrants(wallet, at)
      // `entry.amountNanoUsd` is negative for a debit, so the reserve adds it: this is
      // the fake's model of `balance - cost >= -overdraft` from the §9.4 conditional UPDATE.
      if (wallet.balanceNanoUsd - this.pendingGrants(wallet, at) + entry.amountNanoUsd < -overdraftNanoUsd) return null
      const debit = this.insert(wallet, entry, [])
      this.allocateDebit(wallet, debit, at)
      return debit
    })
  }

  openGrants(ref: WalletRef, order: BurnOrder, now?: Date): Promise<OpenGrant[]> {
    const wallet = this.wallets.get(InMemoryWalletStore.keyOf(ref))
    if (wallet === undefined) return Promise.resolve([])
    return Promise.resolve(this.spendableGrants(wallet, order, now ?? this.now()))
  }

  listEntries(ref: WalletRef, filter: WalletEntryFilter = {}): Promise<WalletEntryPage> {
    const wallet = this.wallets.get(InMemoryWalletStore.keyOf(ref))
    if (wallet === undefined) return Promise.resolve({ entries: [], total: 0 })
    const inOrder = [...(this.entries.get(wallet.id) ?? [])]
    if (filter.order === 'desc') inOrder.reverse()
    const matched = inOrder.filter((entry) => matchesFilter(entry, filter))
    const offset = filter.offset ?? 0
    const end = filter.limit === undefined ? undefined : offset + filter.limit
    return Promise.resolve({ entries: matched.slice(offset, end), total: matched.length })
  }

  findDebitsBefore(query: WalletDebitQuery): Promise<WalletDebit[]> {
    const found: WalletDebit[] = []
    for (const wallet of this.wallets.values()) {
      for (const entry of this.entries.get(wallet.id) ?? []) {
        if (entry.type !== 'debit' || !query.keyPrefixes.some((prefix) => entry.idempotencyKey.startsWith(prefix))) continue
        if (entry.createdAt >= query.olderThan || (query.newerThan !== undefined && entry.createdAt < query.newerThan)) continue
        found.push({ ref: { tenantId: wallet.tenantId, ownerType: wallet.ownerType, ownerId: wallet.ownerId }, entry: { ...entry } })
      }
    }
    found.sort((a, b) => compareDebits(a.entry, b.entry))
    const after = query.after
    const rest = after === undefined ? found : found.filter(({ entry }) => compareDebits(entry, after) > 0)
    return Promise.resolve(rest.slice(0, query.limit))
  }

  reconcile(ref: WalletRef, now?: Date): Promise<Wallet> {
    const at = now ?? this.now()
    const wallet = this.wallets.get(InMemoryWalletStore.keyOf(ref))
    if (wallet === undefined) return Promise.reject(new WalletMissingError())
    this.activateDueGrants(wallet, at)
    this.sweepExpiredGrants(wallet, at)
    wallet.balanceNanoUsd = this.spendableBalance(wallet, at)
    wallet.updatedAt = this.now()
    return Promise.resolve(wallet)
  }

  // Settled so a refusal surfaces as a rejected promise; the body stays synchronous, so the whole refund is atomic.
  refundToSource(ref: WalletRef, input: RefundToSourceInput): Promise<WalletEntry> {
    return settle(() => {
      const { entry, debitEntryId, now } = input
      assertCallerKey(entry.idempotencyKey)
      const wallet = this.wallets.get(InMemoryWalletStore.keyOf(ref))
      if (wallet === undefined) throw new WalletMissingError()
      // The replay is judged on the stored row's own fields before the source is resolved: a debit that appeared later with the same usage id
      // cannot make a retry ambiguous.
      const prior = this.idempotency.get(InMemoryWalletStore.replayKey(wallet.id, entry.idempotencyKey))
      if (prior !== undefined) {
        const linked = prior.entry.refundsEntryId
        if (prior.hash !== InMemoryWalletStore.hashOf(entry, true) || (debitEntryId !== undefined && debitEntryId !== linked)) {
          throw new LedgerIdempotencyConflict(ref.tenantId, entry.idempotencyKey)
        }
        return prior.entry
      }
      const all = this.entries.get(wallet.id) ?? []
      const debit = this.sourceDebit(all, entry, debitEntryId)
      if (debit.idempotencyKey.startsWith('hold:') || debit.idempotencyKey.startsWith('record:')) {
        throw refusal('a debit the library wrote itself (hold: / record:) cannot be refunded to its source')
      }
      const amount = entry.amountNanoUsd
      const earlier = all.filter((other) => other.type === 'refund' && other.refundsEntryId === debit.id)
      const earlierAmount = earlier.reduce((sum, other) => sum + other.amountNanoUsd, 0n)
      const left = -debit.amountNanoUsd - earlierAmount
      const unlinked = debit.usageRecordId === undefined
        ? 0n
        : all
            .filter((other) => other.usageRecordId === debit.usageRecordId && other.refundsEntryId === undefined && (other.type === 'refund' || (other.type === 'adjustment' && other.amountNanoUsd > 0n && !other.idempotencyKey.startsWith('activate:'))))
            .reduce((sum, other) => sum + other.amountNanoUsd, 0n)
      if (amount <= 0n || amount > left - unlinked) throw refusal('the refund is above what the debit has left to restore')
      const parts = this.splitRefund(wallet, debit, earlier, left, amount)
      const stored = this.insert(wallet, { ...entry, refundsEntryId: debit.id }, parts.map(({ grant, part }) => ({ grantEntryId: grant.id, amountNanoUsd: -part })))
      for (const { grant, part } of parts) {
        const expired = (grant.expiresAt !== undefined && grant.expiresAt <= now) || this.idempotency.has(InMemoryWalletStore.replayKey(wallet.id, expiryKey(grant.id)))
        if (!expired) continue
        this.insert(wallet, {
          walletId: wallet.id,
          type: 'expiry',
          amountNanoUsd: -part,
          priority: grant.priority,
          effectiveAt: now,
          idempotencyKey: `${EXPIRY_KEY_PREFIX}refund:${stored.id}:${grant.id}`,
          reason: 'refund restored an expired grant',
        }, [{ grantEntryId: grant.id, amountNanoUsd: part }])
      }
      return stored
    })
  }

  balanceAt(ref: WalletRef, asOf: Date): Promise<bigint> {
    const wallet = this.wallets.get(InMemoryWalletStore.keyOf(ref))
    return Promise.resolve(wallet === undefined ? 0n : this.spendableAt(wallet, asOf))
  }

  balanceBreakdown(ref: WalletRef, asOf: Date): Promise<WalletBalanceBreakdown> {
    const wallet = this.wallets.get(InMemoryWalletStore.keyOf(ref))
    if (wallet === undefined) return Promise.resolve({ asOf, nanoUsd: 0n, unallocatedNanoUsd: 0n, buckets: [] })
    const total = this.spendableAt(wallet, asOf)
    // Due grants count whether or not the activation sweep has credited them yet: a debit at `asOf` would activate them first.
    const open = (this.entries.get(wallet.id) ?? [])
      .filter((entry) => entry.type === 'grant' && entry.effectiveAt <= asOf && (entry.expiresAt === undefined || entry.expiresAt > asOf))
      .map((grant) => ({ ...grant, remainingNanoUsd: grant.amountNanoUsd - this.allocatedOf(grant.id) }))
      .filter((grant) => grant.remainingNanoUsd > 0n)
      .sort((a, b) => compareGrants(a, b, this.burnOrder))
    const held = open.reduce((sum, grant) => sum + grant.remainingNanoUsd, 0n)
    return Promise.resolve({
      asOf,
      nanoUsd: total,
      unallocatedNanoUsd: total - held,
      buckets: open.map((grant) => ({
        grantEntryId: grant.id,
        remainingNanoUsd: grant.remainingNanoUsd,
        priority: grant.priority,
        ...(grant.expiresAt === undefined ? {} : { expiresAt: grant.expiresAt }),
        ...(grant.reason === undefined ? {} : { reason: grant.reason }),
      })),
    })
  }

  /** The debit a refund names by id, or the single debit of the wallet that carries its usage id. */
  private sourceDebit(all: readonly WalletEntry[], entry: NewWalletEntry, debitEntryId: string | undefined): WalletEntry {
    if (debitEntryId !== undefined) {
      const found = all.find((other) => other.id === debitEntryId)
      if (found?.type !== 'debit') throw refusal('the debit to restore is not a debit of this wallet')
      return found
    }
    if (entry.usageRecordId === undefined) throw refusal('a source refund names a debit by id or by usageRecordId')
    const matches = all.filter((other) => other.type === 'debit' && other.usageRecordId === entry.usageRecordId)
    if (matches.length !== 1) throw refusal('the usageRecordId does not name exactly one debit of this wallet')
    return defined(matches[0])
  }

  /**
   * Split a refund across the grants that funded a debit, weighted by what each still has room for, plus one slot for the part no grant funded
   * (credited unallocated). Largest remainder over the sum of the weights; the refund never exceeds that sum, so no part exceeds its weight.
   */
  private splitRefund(wallet: Wallet, debit: WalletEntry, earlier: readonly WalletEntry[], left: bigint, amount: bigint): { grant: WalletEntry; part: bigint }[] {
    const byGrant = new Map<string, bigint>()
    for (const allocation of this.allocations.get(debit.id) ?? []) byGrant.set(allocation.grantEntryId, (byGrant.get(allocation.grantEntryId) ?? 0n) + allocation.amountNanoUsd)
    const funded = [...byGrant].map(([grantEntryId, amountNanoUsd]) => ({ grantEntryId, amountNanoUsd })).sort((a, b) => compareEntryOrder(this.grantOf(wallet, a.grantEntryId), this.grantOf(wallet, b.grantEntryId)))
    const restoredOn = (grantId: string): bigint =>
      earlier.reduce((sum, refund) => sum + (this.allocations.get(refund.id) ?? []).filter((a) => a.grantEntryId === grantId).reduce((inner, a) => inner - a.amountNanoUsd, 0n), 0n)
    const weights = funded.map((allocation) => allocation.amountNanoUsd - restoredOn(allocation.grantEntryId))
    weights.push(left - weights.reduce((sum, weight) => sum + weight, 0n))
    const total = weights.reduce((sum, weight) => sum + weight, 0n)
    const shares = weights.map((weight) => (amount * weight) / total)
    let rest = amount - shares.reduce((sum, share) => sum + share, 0n)
    const byRemainder = weights.map((weight, index) => ({ index, remainder: (amount * weight) % total })).sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1))
    for (const { index } of byRemainder) {
      if (rest === 0n) break
      shares[index] = (defined(shares[index])) + 1n
      rest -= 1n
    }
    return funded.flatMap((allocation, index) => ((defined(shares[index])) > 0n ? [{ grant: this.grantOf(wallet, allocation.grantEntryId), part: defined(shares[index]) }] : []))
  }

  private grantOf(wallet: Wallet, grantId: string): WalletEntry {
    return defined((defined(this.entries.get(wallet.id))).find((entry) => entry.id === grantId))
  }

  /** What a debit at `at` could spend: the column, plus due-not-credited grants, minus pending and expired remainders. */
  private spendableAt(wallet: Wallet, at: Date): bigint {
    let total = wallet.balanceNanoUsd - this.pendingGrants(wallet, at)
    for (const grant of this.entries.get(wallet.id) ?? []) {
      if (grant.type !== 'grant') continue
      if (!this.isCredited(wallet, grant)) {
        if (grant.effectiveAt <= at && (grant.expiresAt === undefined || grant.expiresAt > at)) total += grant.amountNanoUsd
        continue
      }
      if (grant.expiresAt !== undefined && grant.expiresAt <= at) {
        const remaining = grant.amountNanoUsd - this.allocatedOf(grant.id)
        if (remaining > 0n) total -= remaining
      }
    }
    return total
  }

  /** Test accessor — the allocation trail of a consuming (debit/expiry) entry. */
  allocationsOf(entryId: string): readonly WalletAllocation[] {
    return this.allocations.get(entryId) ?? []
  }

  /** Test accessor — every entry of a wallet in append order. */
  entriesOf(ref: WalletRef): readonly WalletEntry[] {
    const wallet = this.wallets.get(InMemoryWalletStore.keyOf(ref))
    return wallet === undefined ? [] : (this.entries.get(wallet.id) ?? [])
  }

  /** Test helper — skew the materialized column to prove `reconcile` repairs it. */
  forceBalance(ref: WalletRef, value: bigint): void {
    const wallet = this.wallets.get(InMemoryWalletStore.keyOf(ref))
    if (wallet !== undefined) wallet.balanceNanoUsd = value
  }

  /** Fetch or (optionally) create the wallet for a ref. */
  private resolveWallet(ref: WalletRef, autoCreate: boolean): Wallet | null {
    const key = InMemoryWalletStore.keyOf(ref)
    const existing = this.wallets.get(key)
    if (existing !== undefined) return existing
    if (!autoCreate) return null
    const now = this.now()
    const wallet: Wallet = {
      id: randomUUID(),
      tenantId: ref.tenantId,
      ownerType: ref.ownerType,
      ownerId: ref.ownerId,
      balanceNanoUsd: 0n,
      createdAt: now,
      updatedAt: now,
    }
    this.wallets.set(key, wallet)
    this.entries.set(wallet.id, [])
    return wallet
  }

  /** Return the stored entry on a matching replay, throw on a conflict, or `null` when new. */
  private replayOrConflict(ref: WalletRef, wallet: Wallet, entry: NewWalletEntry, source = false): WalletEntry | null {
    const prior = this.idempotency.get(InMemoryWalletStore.replayKey(wallet.id, entry.idempotencyKey))
    if (prior === undefined) return null
    if (prior.hash === InMemoryWalletStore.hashOf(entry, source)) return prior.entry
    throw new LedgerIdempotencyConflict(ref.tenantId, entry.idempotencyKey)
  }

  /** Persist an entry, its allocations, and the materialized-balance delta. */
  private insert(
    wallet: Wallet,
    entry: NewWalletEntry,
    allocations: { grantEntryId: string; amountNanoUsd: bigint }[],
  ): WalletEntry {
    const seq = (this.sequences.get(wallet.id) ?? 0n) + 1n
    this.sequences.set(wallet.id, seq)
    const stored: WalletEntry = { ...entry, id: randomUUID(), walletId: wallet.id, createdAt: this.now(), seq, balanceAfterNanoUsd: 0n }
    ;(defined(this.entries.get(wallet.id))).push(stored)
    this.idempotency.set(InMemoryWalletStore.replayKey(wallet.id, entry.idempotencyKey), {
      entry: stored,
      hash: InMemoryWalletStore.hashOf(entry, entry.refundsEntryId !== undefined),
    })
    if (allocations.length > 0) {
      this.allocations.set(
        stored.id,
        allocations.map((allocation) => ({ debitEntryId: stored.id, ...allocation })),
      )
    }
    wallet.balanceNanoUsd += this.balanceDelta(stored)
    stored.balanceAfterNanoUsd = wallet.balanceNanoUsd
    wallet.updatedAt = stored.createdAt
    return stored
  }

  /**
   * The materialized-column delta for an entry. A grant contributes only if it was due as it
   * was appended (judged on the stamped `createdAt`, the store's own clock, not a later read);
   * every other entry contributes its full signed amount, so a grant credited later gets its
   * amount from the `activate:<grantId>` entry that credits it.
   */
  private balanceDelta(entry: WalletEntry): bigint {
    if (entry.type !== 'grant') return entry.amountNanoUsd
    return this.wasCountedAtAppend(entry) ? entry.amountNanoUsd : 0n
  }

  /** Whether a grant contributed to the materialized column when it was appended. */
  private wasCountedAtAppend(grant: WalletEntry): boolean {
    return grant.effectiveAt <= grant.createdAt && (grant.expiresAt === undefined || grant.expiresAt > grant.createdAt)
  }

  /** Whether a grant's amount is part of the materialized column: due at append, or credited since. */
  private isCredited(wallet: Wallet, grant: WalletEntry): boolean {
    return this.wasCountedAtAppend(grant) || this.idempotency.has(InMemoryWalletStore.replayKey(wallet.id, activationKey(grant.id)))
  }

  /**
   * Credit, once each, every grant that is now due, not yet credited and not yet expired, then set the
   * balance to the signed sum of the entries rather than incrementing it, so a balance that already
   * counts a grant (as an earlier reconcile left it) is not credited a second time.
   */
  private activateDueGrants(wallet: Wallet, now: Date): void {
    let activated = false
    const due = (this.entries.get(wallet.id) ?? []).filter(
      (grant) => grant.type === 'grant' && !this.isCredited(wallet, grant) && grant.effectiveAt <= now && (grant.expiresAt === undefined || grant.expiresAt > now),
    )
    // The balance is set to the ledger-derived sum before the first activation, so each activation entry carries the running balance
    // from that point and the last one equals the wallet; a drifted wallet shows as one jump on the first entry.
    if (due.length > 0) wallet.balanceNanoUsd = this.signedBalance(wallet)
    for (const grant of this.entries.get(wallet.id) ?? []) {
      if (grant.type !== 'grant' || this.isCredited(wallet, grant)) continue
      if (grant.effectiveAt > now || (grant.expiresAt !== undefined && grant.expiresAt <= now)) continue
      this.insert(wallet, {
        walletId: wallet.id,
        type: 'adjustment',
        amountNanoUsd: grant.amountNanoUsd,
        priority: grant.priority,
        effectiveAt: now,
        idempotencyKey: activationKey(grant.id),
        reason: 'grant activated',
      }, [])
      activated = true
    }
    if (activated) wallet.balanceNanoUsd = this.signedBalance(wallet)
  }

  /** Write an `expiry` entry (with its allocation) for every expired grant with a remainder. */
  private sweepExpiredGrants(wallet: Wallet, now: Date): void {
    for (const grant of this.entries.get(wallet.id) ?? []) {
      if (grant.type !== 'grant') continue
      if (grant.expiresAt === undefined || grant.expiresAt > now) continue
      if (!this.isCredited(wallet, grant)) continue
      const remaining = grant.amountNanoUsd - this.allocatedOf(grant.id)
      if (remaining <= 0n) continue
      this.insert(
        wallet,
        {
          walletId: wallet.id,
          type: 'expiry',
          amountNanoUsd: -remaining,
          priority: grant.priority,
          effectiveAt: now,
          idempotencyKey: expiryKey(grant.id),
          reason: 'grant expired',
        },
        [{ grantEntryId: grant.id, amountNanoUsd: remaining }],
      )
    }
  }

  /** The unspent remainder of credited grants that are not effective yet at `now`: counted by the balance, not spendable. */
  private pendingGrants(wallet: Wallet, now: Date): bigint {
    let total = 0n
    for (const grant of this.entries.get(wallet.id) ?? []) {
      if (grant.type !== 'grant' || !this.isCredited(wallet, grant)) continue
      if (grant.effectiveAt <= now || (grant.expiresAt !== undefined && grant.expiresAt <= now)) continue
      total += grant.amountNanoUsd - this.allocatedOf(grant.id)
    }
    return total
  }

  /** Greedily allocate a debit across the spendable grants in burn order. */
  private allocateDebit(wallet: Wallet, debit: WalletEntry, now: Date): void {
    let remaining = -debit.amountNanoUsd
    const trail: WalletAllocation[] = []
    for (const grant of this.spendableGrants(wallet, this.burnOrder, now)) {
      if (remaining <= 0n) break
      const take = grant.remainingNanoUsd < remaining ? grant.remainingNanoUsd : remaining
      trail.push({ debitEntryId: debit.id, grantEntryId: grant.id, amountNanoUsd: take })
      remaining -= take
    }
    if (trail.length > 0) this.allocations.set(debit.id, trail)
  }

  /** Grants that are effective now, not expired, and still have a remainder, in burn order. */
  private spendableGrants(wallet: Wallet, order: BurnOrder, now: Date): OpenGrant[] {
    const open = (this.entries.get(wallet.id) ?? [])
      .filter(
        (entry) =>
          entry.type === 'grant' &&
          this.isCredited(wallet, entry) &&
          entry.effectiveAt <= now &&
          (entry.expiresAt === undefined || entry.expiresAt > now),
      )
      .map((grant) => ({ ...grant, remainingNanoUsd: grant.amountNanoUsd - this.allocatedOf(grant.id) }))
      .filter((grant) => grant.remainingNanoUsd > 0n)
    return open.sort((a, b) => compareGrants(a, b, order))
  }

  /** Σ of allocations drawn against a grant (debit + expiry). */
  private allocatedOf(grantEntryId: string): bigint {
    let total = 0n
    for (const trail of this.allocations.values()) {
      for (const allocation of trail) {
        if (allocation.grantEntryId === grantEntryId) total += allocation.amountNanoUsd
      }
    }
    return total
  }

  /**
   * The signed sum of the entry ledger (§9.4): every other entry counts in full, and a grant counts in
   * full only if it was due as it was appended (a grant credited later is counted by its activation
   * entry). This is what the materialized column equals before any grant has expired.
   */
  private signedBalance(wallet: Wallet): bigint {
    let total = 0n
    for (const entry of this.entries.get(wallet.id) ?? []) {
      if (entry.type !== 'grant' || this.wasCountedAtAppend(entry)) total += entry.amountNanoUsd
    }
    return total
  }

  /**
   * The balance recomputed from the entry ledger: the signed sum minus the unspent remainder of any
   * credited grant that has expired (whether or not its `expiry` entry has been swept yet). A grant
   * that is not credited counts for nothing. `reconcile` writes this back to the materialized column,
   * healing any drift.
   */
  private spendableBalance(wallet: Wallet, now: Date): bigint {
    let total = this.signedBalance(wallet)
    for (const grant of this.entries.get(wallet.id) ?? []) {
      if (grant.type !== 'grant' || !this.isCredited(wallet, grant)) continue
      if (grant.expiresAt === undefined || grant.expiresAt > now) continue
      const remaining = grant.amountNanoUsd - this.allocatedOf(grant.id)
      if (remaining > 0n) total -= remaining
    }
    return total
  }
}

/** The typed refusal of a refund to source that cannot be applied. */
function refusal(reason: string): AiTokensException {
  return new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, { reason })
}

/** Order two grants by `seq NULLS FIRST, createdAt, id`, as the SQL store does: the order a split breaks its ties in. */
function compareEntryOrder(a: WalletEntry, b: WalletEntry): number {
  // Sequences start at 1, so reading a missing one as 0 puts it first.
  const bySequence = Number((a.seq ?? 0n) - (b.seq ?? 0n))
  return bySequence || a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

/** Signal that a wallet does not exist for a non-creating entry — mapped to insufficient credits. */
export class WalletMissingError extends Error {
  readonly isWalletMissing = true
  constructor() {
    super('wallet does not exist')
    this.name = 'WalletMissingError'
  }
}

/** Order two open grants by the configured burn order (soonest-expiring / priority / fifo). */
function compareGrants(a: OpenGrant, b: OpenGrant, order: BurnOrder): number {
  if (order === 'priority') return a.priority - b.priority
  if (order === 'fifo') return a.createdAt.getTime() - b.createdAt.getTime()
  const aExpiry = a.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY
  const bExpiry = b.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY
  return aExpiry - bExpiry
}

/** True when an entry satisfies every populated filter field. */
function matchesFilter(entry: WalletEntry, filter: WalletEntryFilter): boolean {
  if (filter.type !== undefined && entry.type !== filter.type) return false
  if (filter.from !== undefined && entry.createdAt < filter.from) return false
  if (filter.to !== undefined && entry.createdAt > filter.to) return false
  return true
}

/** The order the sweep pages in: `(createdAt, id)`, ascending, ids in code-unit order. */
function compareDebits(a: { createdAt: Date; id: string }, b: { createdAt: Date; id: string }): number {
  return a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}
