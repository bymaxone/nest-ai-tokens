/**
 * @fileoverview The ledger persistence port (spec §15.1). The append-only usage
 * ledger: idempotent append, atomic state transitions, and aggregate queries.
 * Implemented by the official Prisma adapter or a custom store.
 * @layer server
 */

import type {
  LedgerFilter,
  NewUsageRecord,
  UsageRecord,
  UsageStatus,
  UsageSummary
} from '../../shared'

/** Aggregate cost totals returned by {@link ILedgerStore.sumCost}. */
export interface LedgerCostSummary {
  rawCostNanoUsd: bigint
  billedCostNanoUsd: bigint
  surchargeNanoUsd: bigint
  totalTokens: number
  records: number
}

/** A report group-by dimension (spec §13.1). */
export type ReportGroupBy =
  | 'day'
  | 'week'
  | 'month'
  | 'feature'
  | 'provider'
  | 'model'
  | 'operation'
  | 'serviceTier'
  | 'scope'
  | 'beneficiary'
  | 'tag'
  | 'systemCostCategory'

/**
 * What a transition or an append owes the settlement sweep: the effects of the write have not run yet. A store that
 * supports it records the time of the write and, for a capture, the reserved amount and token count, which the
 * transition overwrites and the outstanding deltas need. The marker is cleared once the effects have run.
 */
export interface OwedEffectsMarker {
  /** The billed amount the hold reserved, kept by a capture because the settled row carries the actuals. */
  reservedBilledNanoUsd?: bigint
  /** The tokens the hold reserved, kept by a capture for the same reason. */
  reservedTokens?: number
  /** The caller's reason for a reversal, kept so that the sweep refunds with the payload the inline refund sent. */
  reason?: string
}

/** A row whose effects are still owed, with the values its marker kept. */
export interface OwedEffects {
  /** The row the effects belong to: a settled hold, a released hold or the compensating record of a reversal. */
  record: UsageRecord
  /** The reserved billed amount, present for a capture. */
  reservedBilledNanoUsd?: bigint
  /** The reserved token count, present for a capture. */
  reservedTokens?: number
  /** The caller's reason, present for a reversal. */
  reason?: string
}

/** The append-only usage ledger port. */
export interface ILedgerStore {
  /**
   * Upsert on `(tenantId, idempotencyKey)` — a replay returns the existing record
   * iff the payload hash matches; a different hash is a conflict (§8.4). When
   * `hashChain` is true and the record is `posted`, the store reads the tenant's
   * last chain hash, computes this record's `prevHash`/`hash`, and persists them
   * ATOMICALLY under a per-tenant lock (§8.6) — the read-compute-write is one
   * serialized operation so concurrent appends never fork the chain. When false
   * (the default), no chain lookup or hashing occurs.
   *
   * `owed`, when given, MUST be persisted with the row in the same write: it is the marker the owed-effects sweep finds
   * through `findEffectsOwed`. A store that ignores it boots and never settles an interrupted row.
   */
  append(
    record: NewUsageRecord,
    payloadHash: string,
    hashChain?: boolean,
    owed?: OwedEffectsMarker
  ): Promise<UsageRecord>
  /**
   * State transitions only (§8.3): `pending→posted` (settle, amounts patched),
   * `pending→released`, `posted→reversed` (annotation only — amount fields
   * rejected). Atomic: returns `null` when the record was not in the expected
   * source state (how exactly one reaper replica wins an expired hold). When
   * `hashChain` is true and `to` is `posted` (settlement), the store computes and
   * persists the record's chain `prevHash`/`hash` under the same per-tenant lock (§8.6).
   *
   * `owed`, when given, MUST be persisted with the transition in the same write, as for `append`.
   */
  transition(
    id: string,
    from: UsageStatus,
    to: UsageStatus,
    patch?: Partial<UsageRecord>,
    hashChain?: boolean,
    owed?: OwedEffectsMarker
  ): Promise<UsageRecord | null>
  /** Look up a record by its per-tenant idempotency key. */
  findByIdempotencyKey(tenantId: string, key: string): Promise<UsageRecord | null>
  /**
   * Load one record by its global id — the reversal path loads the original to
   * negate it into a compensating record (§8.5). Returns `null` when absent.
   */
  findById(id: string): Promise<UsageRecord | null>
  /**
   * OPTIONAL read of one record by its id inside one tenant, for the `./admin` reads: `null` when no such record exists in that tenant,
   * including when the id belongs to another tenant. Unlike {@link ILedgerStore.findById} the tenant is part of the key, so a caller
   * that holds an id from elsewhere cannot read another tenant's record. A store that omits it makes `getUsageRecord` answer
   * `AI_TOKENS_NOT_SUPPORTED`.
   */
  findByIdForTenant?(tenantId: string, id: string): Promise<UsageRecord | null>
  /**
   * Rows whose marker was written before `olderThan` and not yet cleared, oldest first. Required: the owed-effects sweep
   * finishes the effects of a row whose write committed and whose legs did not, and it cannot run without the marker.
   */
  findEffectsOwed(olderThan: Date, limit: number): Promise<OwedEffects[]>
  /**
   * The marker of one row with what it kept, or `null` when the row owes nothing. A reversal reads it to settle the
   * original's capture legs before it reverses. Required.
   */
  findEffectsOwedFor(id: string): Promise<OwedEffects | null>
  /**
   * Clear the marker of a row once its effects have run. Idempotent; `false` when the row has none. Required.
   */
  clearEffectsOwed(id: string): Promise<boolean>
  /**
   * Find pending holds older than `olderThan` for the reaper sweep. `excludeIds`, when given and not empty, names holds the sweep
   * already failed to release: a store SHOULD leave them out of the scan, so that holds which keep failing cannot fill every
   * batch and hide the healthy ones behind them. A store that ignores it is still correct: the reaper drops those rows itself,
   * and the sweep ends without reaching the holds that stay hidden.
   */
  findExpiredHolds(
    olderThan: Date,
    limit: number,
    excludeIds?: readonly string[]
  ): Promise<UsageRecord[]>
  /**
   * Query records by filter. A store MUST apply every populated filter field, `correlationId` included (a record matches when its
   * `correlationId` equals it); a store that ignores a field returns unfiltered rows.
   */
  query(filter: LedgerFilter): Promise<UsageRecord[]>
  /** Aggregate cost/token totals for a filter; a store MUST apply `correlationId` here too, or the totals count unfiltered rows. */
  sumCost(filter: LedgerFilter): Promise<LedgerCostSummary>
  /**
   * OPTIONAL scalable aggregation (spec §13.1): `SUM … GROUP BY` across the report
   * dimensions, computed in the store (the official Prisma adapter uses SQL). A
   * store that omits it falls back to `UsageReportService`'s documented
   * query-and-aggregate-in-memory path, capped at `reporting.maxExportRows`.
   *
   * `limit` asks for `limit` groups; which ones come back is not specified (the Prisma adapter returns the first in its key order). A store that honours it MUST return exactly `min(limit, number of groups)`
   * groups, never fewer: the caller reads any answer of at most its own ceiling as complete, so a store that caps at a lower number of its
   * own would silently drop groups from the summary and the export. A store that cannot do that MUST ignore the argument and return every
   * group: the caller counts what it gets. With an empty `groupBy` the argument has no effect and is not checked. The caller reads an answer
   * above its ceiling as "too many groups", never as a page. For a grouped read the official Prisma adapter answers `AI_TOKENS_STORE_ERROR`
   * for a `limit` that is not a positive safe integer, as it does for any statement its database refuses.
   */
  summarize?(
    filter: LedgerFilter,
    groupBy: ReportGroupBy[],
    limit?: number
  ): Promise<UsageSummary[]>
  /**
   * The last posted record's hash for a tenant (hash-chain continuation, §8.6).
   * The chain is serialized per tenant: the official Prisma adapter takes a
   * Postgres advisory lock so the last-hash read and the chained append/settle run
   * as one atomic operation; an in-memory store simulates this with a per-tenant
   * mutex. Returns `null` before the tenant's first chained record.
   */
  lastHash(tenantId: string): Promise<string | null>
  /**
   * OPTIONAL liveness probe read by the `./observability` health indicator: resolve when the store answers, reject when it does not.
   * It must send no real traffic (no write, no scan) and stop when `signal` aborts.
   */
  ping?(signal?: AbortSignal): Promise<void>
  /**
   * OPTIONAL count of the holds that are pending now, read on every scrape by the `./observability` holds gauge, so it must be cheap.
   * A store that omits it gets no holds gauge.
   */
  countActiveHolds?(): Promise<number>
}
