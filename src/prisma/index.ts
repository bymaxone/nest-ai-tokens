/**
 * @fileoverview `PrismaAiTokensStore` — the official PostgreSQL adapter (spec
 * §15.1–15.3). It implements the ledger + pricing halves of `IAiTokensStore`
 * against any Prisma client with the raw-query members of `PrismaRawClient`, talking to
 * PostgreSQL EXCLUSIVELY through PARAMETERIZED raw SQL (`$queryRawUnsafe`/
 * `$executeRawUnsafe`/`$transaction`) so it never depends on generated model delegates
 * or on Prisma's runtime, and stays valid against the host's schema and generator.
 * Column identifiers are checked constants (never interpolated from input) and
 * every value is a bound parameter, so the raw SQL is injection-safe (see `./sql`). Money is
 * `BIGINT` nano-USD; `unitRates` round-trip as JSON of decimal strings; the
 * `markupMultiplier` `Decimal(10,4)` maps to a `number` at the boundary (exact by
 * the 4-dp rule, §7.2). Store errors map to the domain catalog (§15.2); a payload
 * hash mismatch on the `(tenantId, idempotencyKey)` unique index becomes the
 * exactly-once conflict, and unknown driver errors become `AI_TOKENS_STORE_ERROR`
 * (connection details are never leaked). Row shapes, mappers, and SQL builders live
 * in `./adapter-sql`; the wallet/budget halves use the same conditional-write
 * discipline as the ledger half (§9.4, §10.8).
 * @layer prisma
 */

import { randomUUID } from 'node:crypto'
import type {
  AiOperation,
  Budget,
  LedgerFilter,
  MeteringScope,
  NewPriceVersion,
  NewUsageRecord,
  NewWalletEntry,
  PriceVersion,
  ProviderId,
  ServiceTier,
  UsageRecord,
  UsageStatus,
  UsageSummary,
  Wallet,
  WalletEntry,
  WalletRef
} from '../shared'
import type {
  ApplicationOutcome,
  BudgetApplication,
  BudgetDelta,
  BudgetKey,
  BudgetLimits,
  BudgetReference,
  BudgetWindowSpend,
  CommitOutcome,
  DropOutcome,
  StaleReference,
  StaleReferenceQuery,
  IAiTokensStore,
  LedgerCostSummary,
  OpenGrant,
  OwedEffects,
  OwedEffectsMarker,
  PricedModel,
  PriceUpsertDecision,
  WalletDebit,
  WalletDebitQuery,
  AppendEntryOptions,
  RefundToSourceInput,
  ReplayOptions,
  WalletBalanceBreakdown,
  WalletEntriesAfterQuery,
  WalletEntryFilter,
  WalletEntryPage,
  WalletEntryWithUsage,
  WalletHeld,
  WalletOverviewQuery,
  WalletOverviewRow,
  BudgetListQuery
} from '../server'
// By package specifier, not by relative path: entry points are separate
// bundles, so a relative import would copy the class into this one and the
// server's four `instanceof AiTokensException` guards would stop matching
// what this store throws — silently, since the copy has the same name.
import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { SqlClient, type PrismaRawClient, type SqlExecutor } from './raw-client'
import { BudgetApplications } from './budget-applications'
import { guardStoreErrors } from './store-boundary'
import {
  adjustWindowSql,
  consumeWindowSql,
  ensureWindowSql,
  findBudgetSql,
  matchingBudgetsSql,
  removeBudgetSql,
  removeBudgetWindowsSql,
  resetWindowSql,
  windowSql
} from './budget-statements'
import type { ReportGroupBy } from '../server/interfaces/ledger-store.interface'
import { join, sql } from './sql'
import { mapUsageSummaryRow, usageSummarySql, type UsageSummaryRow } from './usage-summary-sql'
import {
  clearEffectsOwedSql,
  effectsOwedForSql,
  effectsOwedSql,
  mapOwedRow,
  withMarkerSql
} from './effects-owed-sql'
import {
  LedgerIdempotencyConflict,
  isLedgerIdempotencyConflict
} from '../server/services/ledger-idempotency-conflict'
import { isWellFormedText } from '../shared/utils/well-formed'
import { chainHash } from '../server/utils/hash-chain'
import { RESERVED_KEY_REASON, isReservedWalletKey } from '../server/utils/wallet-keys'
import {
  USAGE_COLUMNS_SQL,
  firstOrThrow,
  isUniqueViolation,
  isWalletMissing,
  mapOpenGrantRow,
  mapPriceRow,
  mapUsageRow,
  mapWalletEntryRow,
  mapWalletRow,
  statusAssignments,
  awaitStatement,
  storeError,
  usageValues,
  walletEntryMatches,
  walletEntryWhere
} from './adapter-sql'
import { budgetsByTenantSql } from './budget-list-sql'
import { mapBudgetRow, mapBudgetWindowRow, upsertBudgetSql } from './budget-rows'
import {
  balanceAtSql,
  balanceBreakdownSql,
  breakdownOf,
  type BreakdownRow
} from './balance-statements'
import { refundWithin } from './refund-to-source'
import { seedPriceWithin, upsertPriceWithin } from './price-writes'
import {
  mapWalletOverviewRow,
  walletOverviewSql,
  type WalletOverviewSqlRow
} from './wallet-overview-sql'
import {
  mapWalletEntryWithUsageRow,
  mapWalletHeldRow,
  walletEntriesAfterSql,
  walletHeldSql,
  type WalletEntryWithUsageRow,
  type WalletHeldRow
} from './wallet-reads-sql'
import { appendEntryWithin, debitWithin, reconcileWithin } from './wallet-transactions'
import { untilAborted } from './abortable'
import {
  activeHoldsSql,
  costSummarySql,
  expiredHoldsSql,
  pingSql,
  priceHistorySql,
  resolveRateSql,
  nextPriceFromSql,
  usageQuerySql
} from './ledger-statements'
import {
  mapWalletDebitRow,
  openGrantsSql,
  walletDebitsSql,
  walletEntriesCountSql,
  walletEntriesPageSql,
  type WalletDebitRow
} from './wallet-statements'
import type {
  BudgetRow,
  BudgetWindowRow,
  OpenGrantRow,
  PriceRow,
  UsageRow,
  WalletEntryRow,
  WalletRow
} from './adapter-sql'

/**
 * Refuse a caller's entry whose key is in the namespace the store writes for itself. The error is built
 * here, from the class this entry point takes from the package root.
 */
function assertCallerKey(idempotencyKey: string): void {
  if (!isReservedWalletKey(idempotencyKey)) return
  throw new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, {
    reason: RESERVED_KEY_REASON
  })
}

/**
 * The official PostgreSQL adapter. Construct it with the host's `PrismaClient`
 * (the host's schema must include the shipped models, §15.3).
 */
export class PrismaAiTokensStore implements IAiTokensStore {
  private readonly prisma: SqlClient
  private readonly applications: BudgetApplications
  private readonly burnOrder: 'expiry' | 'priority' | 'fifo'

  /**
   * @param client The host's Prisma client (talks to PostgreSQL); any client with the raw-query members of {@link PrismaRawClient}.
   * @param options Optional wallet grant burn order (must match the module's `wallets.burnOrder`; default `'expiry'`).
   */
  constructor(
    client: PrismaRawClient,
    options: { burnOrder?: 'expiry' | 'priority' | 'fifo' } = {}
  ) {
    this.prisma = new SqlClient(client)
    this.applications = new BudgetApplications(this.prisma)
    // The option is the host's own: one left out is not answered by a key planted on `Object.prototype`.
    this.burnOrder =
      (Object.hasOwn(options, 'burnOrder') ? options.burnOrder : undefined) ?? 'expiry'
    return guardStoreErrors(
      this,
      (error) => isWalletMissing(error) || isLedgerIdempotencyConflict(error)
    )
  }

  async append(
    record: NewUsageRecord,
    payloadHash: string,
    hashChain?: boolean,
    owed?: OwedEffectsMarker
  ): Promise<UsageRecord> {
    try {
      if (hashChain === true && record.status === 'posted') {
        return await this.prisma.transaction((tx) =>
          this.insertChained(tx, record, payloadHash, owed)
        )
      }
      return await this.insert(this.prisma, randomUUID(), record, payloadHash, null, null, owed)
    } catch (error) {
      if (isUniqueViolation(error)) return this.replayOrConflict(record, payloadHash)
      throw storeError(error)
    }
  }

  transition(
    id: string,
    from: UsageStatus,
    to: UsageStatus,
    patch?: Partial<UsageRecord>,
    hashChain?: boolean,
    owed?: OwedEffectsMarker
  ): Promise<UsageRecord | null> {
    if (hashChain === true && to === 'posted') return this.settleChained(id, from, patch, owed)
    return this.updateStatus(this.prisma, id, from, to, patch, null, null, owed)
  }

  async findEffectsOwed(olderThan: Date, limit: number): Promise<OwedEffects[]> {
    return (await this.prisma.query<UsageRow[]>(effectsOwedSql(olderThan, limit))).map(mapOwedRow)
  }

  async findEffectsOwedFor(id: string): Promise<OwedEffects | null> {
    const [row] = await this.prisma.query<UsageRow[]>(effectsOwedForSql(id))
    return row === undefined ? null : mapOwedRow(row)
  }

  async clearEffectsOwed(id: string): Promise<boolean> {
    return (await this.prisma.query<unknown[]>(clearEffectsOwedSql(id))).length > 0
  }

  async findByIdempotencyKey(tenantId: string, key: string): Promise<UsageRecord | null> {
    const rows = await this.prisma.query<UsageRow[]>(
      sql`SELECT * FROM "ai_usage_records" WHERE "tenantId" = ${tenantId} AND "idempotencyKey" = ${key} LIMIT 1`
    )
    return rows[0] === undefined ? null : mapUsageRow(rows[0])
  }

  async findById(id: string): Promise<UsageRecord | null> {
    const rows = await this.prisma.query<UsageRow[]>(
      sql`SELECT * FROM "ai_usage_records" WHERE "id" = ${id} LIMIT 1`
    )
    return rows[0] === undefined ? null : mapUsageRow(rows[0])
  }

  async findByIdForTenant(tenantId: string, id: string): Promise<UsageRecord | null> {
    const rows = await this.prisma.query<UsageRow[]>(
      sql`SELECT * FROM "ai_usage_records" WHERE "tenantId" = ${tenantId} AND "id" = ${id} LIMIT 1`
    )
    return rows[0] === undefined ? null : mapUsageRow(rows[0])
  }

  async findExpiredHolds(
    olderThan: Date,
    limit: number,
    excludeIds?: readonly string[]
  ): Promise<UsageRecord[]> {
    const rows = await this.prisma.query<UsageRow[]>(expiredHoldsSql(olderThan, limit, excludeIds))
    return rows.map(mapUsageRow)
  }

  async countActiveHolds(): Promise<number> {
    const rows = await this.prisma.query<{ holds: bigint | number | string }[]>(activeHoldsSql())
    return Number(rows[0]?.holds ?? 0)
  }

  async ping(signal?: AbortSignal): Promise<void> {
    await untilAborted(() => this.prisma.query(pingSql()), signal)
  }

  async query(filter: LedgerFilter): Promise<UsageRecord[]> {
    const rows = await awaitStatement(this.prisma.query<UsageRow[]>(usageQuerySql(filter)))
    return rows.map(mapUsageRow)
  }

  async sumCost(filter: LedgerFilter): Promise<LedgerCostSummary> {
    const rows = await this.prisma.query<
      { raw: bigint; billed: bigint; surcharge: bigint; tokens: bigint; records: number }[]
    >(costSummarySql(filter))
    const row = rows[0] ?? { raw: 0n, billed: 0n, surcharge: 0n, tokens: 0n, records: 0 }
    return {
      rawCostNanoUsd: row.raw,
      billedCostNanoUsd: row.billed,
      surchargeNanoUsd: row.surcharge,
      totalTokens: Number(row.tokens),
      records: row.records
    }
  }

  async summarize(filter: LedgerFilter, groupBy: ReportGroupBy[]): Promise<UsageSummary[]> {
    const rows = await this.prisma.query<UsageSummaryRow[]>(usageSummarySql(filter, groupBy))
    return rows.map((row) => mapUsageSummaryRow(row, groupBy))
  }

  lastHash(tenantId: string): Promise<string | null> {
    return this.lastHashWithin(this.prisma, tenantId)
  }

  async resolveRate(
    provider: ProviderId,
    model: string,
    operation: AiOperation,
    serviceTier: ServiceTier,
    at: Date
  ): Promise<PriceVersion | null> {
    const rows = await this.prisma.query<PriceRow[]>(
      resolveRateSql(provider, model, operation, serviceTier, at)
    )
    return rows[0] === undefined ? null : mapPriceRow(rows[0])
  }

  async nextPriceFrom(
    provider: ProviderId,
    model: string,
    operation: AiOperation,
    serviceTier: ServiceTier,
    after: Date
  ): Promise<Date | null> {
    const rows = await this.prisma.query<{ next: Date | null }[]>(
      nextPriceFromSql(provider, model, operation, serviceTier, after)
    )
    return rows[0]?.next ?? null
  }

  /**
   * Insert `input` as the new open row at its own date, or now when it has none, with no rule beyond the date.
   * For seeding and fixtures only: it applies no refusal rule and emits no audit event. Use
   * `PricingService.upsertPrice` for an audited change.
   */
  upsertPrice(input: NewPriceVersion): Promise<PriceVersion> {
    return this.upsertPriceVersion(input, () => ({
      effectiveFrom: input.effectiveFrom ?? new Date()
    }))
  }

  async upsertPriceVersion(
    input: NewPriceVersion,
    decide: PriceUpsertDecision
  ): Promise<PriceVersion> {
    return upsertPriceWithin(this.prisma, input, decide)
  }

  /**
   * Insert a price row only when its (provider, model, operation, serviceTier) tuple has no
   * row yet. The check and the insert run in one transaction under the same per-tuple
   * `pg_advisory_xact_lock` as {@link upsertPriceVersion}, so concurrent boots serialize on the
   * tuple, the loser finds the winner's row and inserts nothing, and the lock is released
   * when the transaction ends rather than when the connection does.
   */
  async seedPrice(input: NewPriceVersion): Promise<boolean> {
    return seedPriceWithin(this.prisma, input)
  }

  async getPriceHistory(
    provider: ProviderId,
    model: string,
    operation: AiOperation,
    serviceTier?: ServiceTier
  ): Promise<PriceVersion[]> {
    const rows = await this.prisma.query<PriceRow[]>(
      priceHistorySql(provider, model, operation, serviceTier)
    )
    return rows.map(mapPriceRow)
  }

  async listModels(provider: ProviderId): Promise<PricedModel[]> {
    const rows = await this.prisma.query<
      { model: string; operation: string; serviceTier: string }[]
    >(sql`
      SELECT DISTINCT "model", "operation", "serviceTier" FROM "ai_model_prices" WHERE "provider" = ${provider}
    `)
    return rows.map((row) => ({
      model: row.model,
      operation: row.operation as AiOperation,
      serviceTier: row.serviceTier as ServiceTier
    }))
  }

  /**
   * Session-scoped advisory lock: the first caller on a connection wins, and the lock is held
   * until that connection closes, not when a boot ends.
   *
   * @deprecated Use {@link seedPrice}, which seeds atomically under a transaction-scoped lock.
   */
  async acquireSeedLock(key: string): Promise<boolean> {
    // The class is public, so a host can reach it without the server's guards; the key is never repeated in the reason.
    if (!isWellFormedText(key)) {
      throw new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, {
        reason: 'key must be well-formed UTF-16'
      })
    }
    const rows = await this.prisma.query<{ acquired: boolean }[]>(
      sql`SELECT pg_try_advisory_lock(hashtext(${key})::bigint) AS "acquired"`
    )
    return rows[0]?.acquired ?? false
  }

  /** Insert one usage row and return it; shared by the plain and chained paths. */
  private async insert(
    executor: SqlExecutor,
    id: string,
    record: NewUsageRecord,
    payloadHash: string,
    prevHash: string | null,
    hash: string | null,
    owed?: OwedEffectsMarker
  ): Promise<UsageRecord> {
    const rows = await executor.query<UsageRow[]>(
      withMarkerSql(
        sql`INSERT INTO "ai_usage_records" (${USAGE_COLUMNS_SQL}) VALUES (${join(usageValues(id, record, payloadHash, prevHash, hash))}) RETURNING *`,
        owed
      )
    )
    return mapUsageRow(firstOrThrow(rows))
  }

  /** Insert a `posted` row under the per-tenant chain lock (§8.6). */
  private async insertChained(
    tx: SqlExecutor,
    record: NewUsageRecord,
    payloadHash: string,
    owed?: OwedEffectsMarker
  ): Promise<UsageRecord> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${record.tenantId})::bigint)`)
    const prevHash = await this.lastHashWithin(tx, record.tenantId)
    const id = randomUUID()
    const hash = chainHash(prevHash, { ...record, id })
    return this.insert(tx, id, record, payloadHash, prevHash, hash, owed)
  }

  /** Settle a hold `pending → posted`, computing its chain hash under the lock (§8.6). */
  private settleChained(
    id: string,
    from: UsageStatus,
    patch?: Partial<UsageRecord>,
    owed?: OwedEffectsMarker
  ): Promise<UsageRecord | null> {
    return this.prisma.transaction(async (tx) => {
      const rows = await tx.query<UsageRow[]>(
        sql`SELECT * FROM "ai_usage_records" WHERE "id" = ${id} AND "status" = ${from} FOR UPDATE`
      )
      if (rows[0] === undefined) return null
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${rows[0].tenantId})::bigint)`)
      const prevHash = await this.lastHashWithin(tx, rows[0].tenantId)
      const settled = { ...mapUsageRow(rows[0]), ...patch, status: 'posted' as const }
      return this.updateStatus(
        tx,
        id,
        from,
        'posted',
        patch,
        prevHash,
        chainHash(prevHash, settled),
        owed
      )
    })
  }

  /** Atomic status transition via a conditional `UPDATE`; 0 rows → `null` (§8.3). */
  private async updateStatus(
    executor: SqlExecutor,
    id: string,
    from: UsageStatus,
    to: UsageStatus,
    patch: Partial<UsageRecord> | undefined,
    prevHash: string | null,
    hash: string | null,
    owed?: OwedEffectsMarker
  ): Promise<UsageRecord | null> {
    const assignments = statusAssignments(from, to, patch, prevHash, hash)
    const rows = await executor.query<UsageRow[]>(
      withMarkerSql(
        sql`UPDATE "ai_usage_records" SET ${assignments} WHERE "id" = ${id} AND "status" = ${from} RETURNING *`,
        owed
      )
    )
    return rows[0] === undefined ? null : mapUsageRow(rows[0])
  }

  /**
   * The tenant's last chain hash: the hash that no other record of the tenant names as its predecessor. The tail is
   * found by the chain's own links and not by creation time, because rows stamped by different clocks (a database
   * that changed the zone it stamps in) do not sort in the order they were written. Should the chain already have
   * forked, the newest of the tails is taken, ties broken by id.
   */
  private async lastHashWithin(executor: SqlExecutor, tenantId: string): Promise<string | null> {
    const rows = await executor.query<{ hash: string }[]>(sql`
      SELECT r."hash" FROM "ai_usage_records" r
      WHERE r."tenantId" = ${tenantId} AND r."hash" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM "ai_usage_records" n WHERE n."tenantId" = ${tenantId} AND n."prevHash" = r."hash")
      ORDER BY r."createdAt" DESC, r."id" DESC LIMIT 1
    `)
    return rows[0]?.hash ?? null
  }

  async getWallet(ref: WalletRef): Promise<Wallet | null> {
    const rows = await this.prisma.query<WalletRow[]>(sql`
      SELECT * FROM "ai_wallets"
      WHERE "tenantId" = ${ref.tenantId} AND "ownerType" = ${ref.ownerType} AND "ownerId" = ${ref.ownerId} LIMIT 1
    `)
    return rows[0] === undefined ? null : mapWalletRow(rows[0])
  }

  async appendEntry(
    ref: WalletRef,
    entry: NewWalletEntry,
    allocations: { grantEntryId: string; amountNanoUsd: bigint }[] = [],
    options?: AppendEntryOptions
  ): Promise<WalletEntry> {
    assertCallerKey(entry.idempotencyKey)
    try {
      return await this.prisma.transaction((tx) =>
        appendEntryWithin(tx, ref, entry, allocations, options)
      )
    } catch (error) {
      if (isUniqueViolation(error))
        return this.replayOrConflictWallet(ref, entry, options?.onReplay)
      if (isWalletMissing(error)) throw error
      throw storeError(error)
    }
  }

  async conditionalDebit(
    ref: WalletRef,
    entry: NewWalletEntry,
    overdraftNanoUsd: bigint,
    now?: Date,
    options?: ReplayOptions
  ): Promise<WalletEntry | null> {
    assertCallerKey(entry.idempotencyKey)
    try {
      return await this.prisma.transaction((tx) =>
        debitWithin(tx, ref, entry, overdraftNanoUsd, this.burnOrder, now, options?.onReplay)
      )
    } catch (error) {
      if (isLedgerIdempotencyConflict(error)) throw error
      if (isUniqueViolation(error))
        return this.replayOrConflictWallet(ref, entry, options?.onReplay)
      throw storeError(error)
    }
  }

  async openGrants(
    ref: WalletRef,
    order: 'expiry' | 'priority' | 'fifo',
    now?: Date
  ): Promise<OpenGrant[]> {
    const wallet = await this.getWallet(ref)
    if (wallet === null) return []
    const rows = await this.prisma.query<OpenGrantRow[]>(openGrantsSql(wallet.id, order, now))
    return rows.map(mapOpenGrantRow)
  }

  async listEntries(
    ref: WalletRef,
    filter: WalletEntryFilter = Object.create(null) as WalletEntryFilter
  ): Promise<WalletEntryPage> {
    const wallet = await this.getWallet(ref)
    if (wallet === null) return { entries: [], total: 0 }
    const where = walletEntryWhere(wallet.id, filter)
    // One statement after the other, each waited for natively: `Promise.all` asks the live `Promise.resolve` for every element and builds its
    // answer with the live species, which a host can make answer for the page and the count.
    const entries = await awaitStatement(
      this.prisma.query<WalletEntryRow[]>(walletEntriesPageSql(where, filter))
    )
    const counts = await awaitStatement(
      this.prisma.query<{ total: bigint }[]>(walletEntriesCountSql(where))
    )
    return { entries: entries.map(mapWalletEntryRow), total: Number(counts[0]?.total ?? 0n) }
  }

  async heldFor(ref: WalletRef): Promise<WalletHeld> {
    const rows = await this.prisma.query<WalletHeldRow[]>(walletHeldSql(ref))
    return mapWalletHeldRow(rows[0])
  }

  async listEntriesAfter(
    ref: WalletRef,
    query: WalletEntriesAfterQuery
  ): Promise<WalletEntryWithUsage[]> {
    const rows = await this.prisma.query<WalletEntryWithUsageRow[]>(
      walletEntriesAfterSql(ref, query)
    )
    return rows.map(mapWalletEntryWithUsageRow)
  }

  async listWallets(query: WalletOverviewQuery): Promise<WalletOverviewRow[]> {
    const rows = await this.prisma.query<WalletOverviewSqlRow[]>(walletOverviewSql(query))
    return rows.map(mapWalletOverviewRow)
  }

  async refundToSource(ref: WalletRef, input: RefundToSourceInput): Promise<WalletEntry> {
    const { entry, debitEntryId, now } = input
    assertCallerKey(entry.idempotencyKey)
    try {
      return await this.prisma.transaction((tx) => refundWithin(tx, ref, entry, debitEntryId, now))
    } catch (error) {
      if (isLedgerIdempotencyConflict(error)) throw error
      if (isWalletMissing(error)) throw error
      throw storeError(error)
    }
  }

  async balanceAt(ref: WalletRef, asOf: Date): Promise<bigint> {
    const wallet = await this.getWallet(ref)
    if (wallet === null) return 0n
    const rows = await awaitStatement(
      this.prisma.query<{ balance: bigint }[]>(balanceAtSql(wallet.id, asOf))
    )
    return rows[0]?.balance ?? 0n
  }

  async balanceBreakdown(ref: WalletRef, asOf: Date): Promise<WalletBalanceBreakdown> {
    const wallet = await this.getWallet(ref)
    if (wallet === null) return { asOf, nanoUsd: 0n, unallocatedNanoUsd: 0n, buckets: [] }
    const rows = await awaitStatement(
      this.prisma.query<BreakdownRow[]>(balanceBreakdownSql(wallet.id, asOf, this.burnOrder))
    )
    return breakdownOf(asOf, rows)
  }

  async findDebitsBefore(query: WalletDebitQuery): Promise<WalletDebit[]> {
    const rows = await awaitStatement(this.prisma.query<WalletDebitRow[]>(walletDebitsSql(query)))
    return rows.map(mapWalletDebitRow)
  }

  async reconcile(ref: WalletRef, now?: Date): Promise<Wallet> {
    const wallet = await this.getWallet(ref)
    if (wallet === null)
      throw new AiTokensException('AI_TOKENS_INSUFFICIENT_CREDITS', undefined, {
        reason: 'wallet does not exist'
      })
    return this.prisma.transaction((tx) => reconcileWithin(tx, wallet.id, now))
  }

  async upsert(
    input: Omit<Budget, 'id' | 'createdAt'> & { id?: string; createdAt?: Date }
  ): Promise<Budget> {
    const id = input.id ?? randomUUID()
    const rows = await this.prisma.query<BudgetRow[]>(upsertBudgetSql(id, input))
    // A foreign tenant's id updates nothing: refuse it without saying whose it is.
    if (rows[0] === undefined)
      throw new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, {
        reason: 'budget id is not available'
      })
    return mapBudgetRow(rows[0])
  }

  async remove(key: BudgetKey): Promise<void> {
    await this.prisma.transaction(async (tx) => {
      await tx.execute(removeBudgetWindowsSql(key.id, key.tenantId))
      await tx.execute(removeBudgetSql(key.id, key.tenantId))
    })
  }

  async findBudgetById(key: BudgetKey): Promise<Budget | null> {
    const rows = await this.prisma.query<BudgetRow[]>(findBudgetSql(key.id, key.tenantId))
    return rows[0] === undefined ? null : mapBudgetRow(rows[0])
  }

  async listByTenant(query: BudgetListQuery): Promise<Budget[]> {
    return (await this.prisma.query<BudgetRow[]>(budgetsByTenantSql(query))).map(mapBudgetRow)
  }

  async findMatching(tenantId: string, scope: MeteringScope): Promise<Budget[]> {
    return (
      await this.prisma.query<BudgetRow[]>(matchingBudgetsSql(tenantId, scope, new Date()))
    ).map(mapBudgetRow)
  }

  async conditionalConsume(
    budgetId: string,
    windowStart: Date,
    delta: BudgetDelta,
    limits: BudgetLimits
  ): Promise<boolean> {
    return this.prisma.transaction(async (tx) => {
      await tx.execute(ensureWindowSql(budgetId, windowStart))
      return (
        (
          await tx.query<{ id: string }[]>(consumeWindowSql(budgetId, windowStart, delta, limits))
        )[0] !== undefined
      )
    })
  }

  async adjustWindow(budgetId: string, windowStart: Date, delta: BudgetDelta): Promise<void> {
    await this.prisma.transaction(async (tx) => {
      await tx.execute(ensureWindowSql(budgetId, windowStart))
      await tx.execute(adjustWindowSql(budgetId, windowStart, delta))
    })
  }

  consumeWindowOnce(
    reference: BudgetReference,
    windowStart: Date,
    delta: BudgetDelta,
    limits: BudgetLimits
  ): Promise<ApplicationOutcome> {
    return this.applications.consume(reference, windowStart, delta, limits)
  }

  adjustWindowOnce(
    reference: BudgetReference,
    windowStart: Date,
    delta: BudgetDelta
  ): Promise<'applied' | 'replayed' | 'mismatch'> {
    return this.applications.adjust(reference, windowStart, delta)
  }

  commitReference(reference: BudgetReference): Promise<CommitOutcome> {
    return this.applications.commit(reference)
  }

  dropReference(reference: BudgetReference): Promise<DropOutcome> {
    return this.applications.drop(reference)
  }

  findStaleReferences(query: StaleReferenceQuery): Promise<StaleReference[]> {
    return this.applications.stale(query)
  }

  pruneApplication(application: BudgetApplication, before: Date): Promise<boolean> {
    return this.applications.prune(application, before)
  }

  pruneGivenBack(before: Date, limit: number): Promise<number> {
    return this.applications.pruneGivenBack(before, limit)
  }

  pruneGivenBackExcept(before: Date, limit: number, exceptTenants: string[]): Promise<number> {
    return this.applications.pruneGivenBackExcept(before, limit, exceptTenants)
  }

  async getWindow(budgetId: string, windowStart: Date): Promise<BudgetWindowSpend | null> {
    const rows = await this.prisma.query<BudgetWindowRow[]>(windowSql(budgetId, windowStart))
    return rows[0] === undefined ? null : mapBudgetWindowRow(rows[0])
  }

  async setWindowStart(key: BudgetKey, windowStart: Date): Promise<void> {
    await this.prisma.execute(resetWindowSql(key.id, key.tenantId, windowStart))
  }

  /** Map the P2002 replay-or-conflict path for a wallet entry (§15.2). */
  private async replayOrConflictWallet(
    ref: WalletRef,
    entry: NewWalletEntry,
    onReplay?: () => void
  ): Promise<WalletEntry> {
    const wallet = await this.getWallet(ref)
    if (wallet !== null) {
      const rows = await this.prisma.query<WalletEntryRow[]>(
        sql`SELECT * FROM "ai_wallet_entries" WHERE "walletId" = ${wallet.id} AND "idempotencyKey" = ${entry.idempotencyKey} LIMIT 1`
      )
      if (rows[0] !== undefined && walletEntryMatches(rows[0], entry)) {
        onReplay?.()
        return mapWalletEntryRow(rows[0])
      }
    }
    throw new LedgerIdempotencyConflict(ref.tenantId, entry.idempotencyKey)
  }

  /** Return the existing record on a matching payload replay, else raise the conflict (§15.2). */
  private async replayOrConflict(
    record: NewUsageRecord,
    payloadHash: string
  ): Promise<UsageRecord> {
    const rows = await this.prisma.query<UsageRow[]>(
      sql`SELECT * FROM "ai_usage_records" WHERE "tenantId" = ${record.tenantId} AND "idempotencyKey" = ${record.idempotencyKey} LIMIT 1`
    )
    if (rows[0]?.payloadHash === payloadHash) return mapUsageRow(rows[0])
    throw new LedgerIdempotencyConflict(record.tenantId, record.idempotencyKey)
  }
}

export type { PrismaRawClient, RawExecutor } from './raw-client'
