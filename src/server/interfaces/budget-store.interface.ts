/**
 * @fileoverview The budget persistence port (spec §15.1). Multi-dimension
 * budgets with atomic conditional consume, signed window adjustment, and window
 * rotation. Only validated at init when the budget feature is enabled.
 * @layer server
 */

import type { Budget, MeteringScope, ScopeType } from '../../shared'

/** A signed or absolute per-window spend delta across the three budget dimensions. */
export interface BudgetDelta {
  nanoUsd: bigint
  tokens: number
  count: number
}

/** Limits checked by {@link IBudgetStore.conditionalConsume} (absent = unlimited). */
export interface BudgetLimits {
  nanoUsd?: bigint
  tokens?: number
  count?: number
}

/**
 * The identity of a budget on the admin paths: its id AND its owning tenant, passed as one object so that a store
 * still declaring a bare `budgetId: string` no longer type-checks and cannot silently ignore the tenant. A store
 * answers a key whose tenant does not own the id exactly as it answers an id that does not exist.
 */
export interface BudgetKey {
  tenantId: string
  id: string
}

/** A window's materialized spend counters. */
export interface BudgetWindowSpend {
  spentNanoUsd: bigint
  spentTokens: number
  spentCount: number
}

/**
 * What caused a movement of a budget window, and the budget it moved. A store keeps one record per application, and
 * the pair is unique: a second movement under the same application moves nothing.
 */
export interface BudgetApplication {
  /** What caused the movement, deterministic for the cause (a call key, or an operation and a record id). */
  key: string
  budgetId: string
}

/**
 * A hold on an application by one attempt. An attempt that applies or replays an application takes one reference named
 * by the attempt, unique per attempt; the reference of the call whose ledger row stands is the one named `row`. An
 * application is given back when its last reference is dropped.
 */
export interface BudgetReference extends BudgetApplication {
  attempt: string
}

/**
 * The verdict of a keyed movement: moved now, already moved by this key in this window with this very delta (a
 * reference is taken, nothing moves), refused by a limit (nothing moved or held), or already moved by this key in
 * another window or with another delta (nothing moved or held: the key names another call).
 */
export type ApplicationOutcome = 'applied' | 'replayed' | 'refused' | 'mismatch'

/**
 * The verdict of committing a reference: renamed to `row`; dropped because another attempt of the call already holds
 * `row`; the attempt holds no reference on an application that exists (it was reclaimed); or no such application.
 */
export type CommitOutcome = 'committed' | 'already' | 'gone' | 'absent'

/**
 * The verdict of dropping a reference: dropped and other references remain; dropped and it was the last, so the
 * movement was given back; the application exists and the attempt holds no reference on it; or no such application.
 */
export type DropOutcome = 'kept' | 'unapplied' | 'missing' | 'absent'

/**
 * A reference that is older than a bound, with what its application moved, for the sweep that settles references an
 * attempt left behind. `createdAt` is the reference's own.
 */
export interface StaleReference extends BudgetReference {
  /** The tenant that owns the budget the reference names. */
  tenantId: string
  /** The window the application moved. */
  windowStart: Date
  /** What the application moved. */
  delta: BudgetDelta
  /** When the attempt took the reference, on the store's clock. */
  createdAt: Date
}

/**
 * Which references {@link IBudgetStore.findStaleReferences} lists: those an attempt named (not `row`) and never settled; the
 * `row` references of holds (key `reserve:`), which a released or lost hold can leave behind; or every `row` reference, of
 * any key, whose application may be old enough to delete.
 */
export type StaleSelection = 'attempt' | 'held' | 'retained'

/** Where a page of {@link IBudgetStore.findStaleReferences} stops: the last reference it returned. */
export interface StaleCursor {
  createdAt: Date
  key: string
  budgetId: string
  attempt: string
}

/** A page of stale references. */
export interface StaleReferenceQuery {
  selection: StaleSelection
  /** Only references taken strictly before this instant. */
  olderThan: Date
  /** The most references to return. */
  limit: number
  /** Continue after this reference of the same ordering; the first page when absent. */
  after?: StaleCursor
}

/** Where a page of {@link IBudgetStore.listByTenant} stops: the last budget it returned. */
export interface BudgetListCursor {
  createdAt: Date
  id: string
}

/** A page of the budgets of one tenant, for the `./admin` reads. */
export interface BudgetListQuery {
  tenantId: string
  /** Only budgets whose scope has this type. */
  scopeType?: ScopeType
  /** Only budgets whose scope has this id. */
  scopeId?: string
  /** Only budgets that count this feature, or that count every feature. */
  feature?: string
  /** `false`: leave out a budget whose `expiresAt` is at or before `now`. */
  includeExpired: boolean
  /**
   * The instant `includeExpired` is judged at. A store may ignore it and return expired budgets too: the caller
   * drops every budget whose `expiresAt` is at or before `now` when `includeExpired` is `false`, and never relies on the
   * store to have done so.
   */
  now: Date
  /** The most budgets to return. */
  limit: number
  /** Continue after this budget of the ordering `(createdAt, id)` ascending; the first page when absent. */
  after?: BudgetListCursor
}

/** What {@link IBudgetStore.rotate} writes. */
export interface BudgetRotation {
  /** The new anchor of the budget. */
  anchorAt: Date
  /** The start of the fresh window; its spend is zero. */
  windowStart: Date
  /** The manager the caller acts as; `undefined` when the call names none. The key is always present. */
  managedBy?: string | undefined
}

/** What {@link IBudgetStore.replace} saved, and what it replaced. */
export interface BudgetReplacement {
  /** The budget as stored. */
  budget: Budget
  /** The budget the save replaced, as the save's own write found it; `null` when the save created the budget. */
  previous: Budget | null
}

/** The budget port. */
export interface IBudgetStore {
  /**
   * Create or replace a budget. `createdAt` is the creation instant on the caller's clock, the one the records the
   * budget counts are stamped by: a store writes it as given, never from a clock of its own, and keeps the stored value
   * when the budget already exists. An `id` that belongs to another tenant MUST NOT be overwritten: the store throws
   * instead, without naming the other tenant.
   */
  upsert(
    budget: Omit<Budget, 'id' | 'createdAt'> & { id?: string; createdAt?: Date }
  ): Promise<Budget>
  /**
   * Optional. {@link IBudgetStore.upsert} that also answers the budget it replaced: `previous` is the row the save's own
   * write changed, so two saves of one id at the same time each report the row they replaced and exactly one reports a
   * creation. The rules of `upsert` hold, including the refusal of an id that belongs to another tenant. A store without it
   * makes the audit event of a save say whether it created or replaced from a read made before the write, which a
   * concurrent save can make stale.
   */
  replace?(
    budget: Omit<Budget, 'id' | 'createdAt'> & { id?: string; createdAt?: Date }
  ): Promise<BudgetReplacement>
  /**
   * Optional. {@link IBudgetStore.replace} for a save that names the manager it acts as, and the only way a manager is written:
   * `upsert` and `replace` never write or read one. In one atomic write, and never a read followed by a write, the store refuses with
   * `AI_TOKENS_BUDGET_MANAGED` a row whose manager is set and is not `managedBy`, and otherwise saves the budget and sets the row's
   * manager to `managedBy`, which claims a row that had none. The rules of `replace` hold, including the refusal of an id that belongs
   * to another tenant, which is judged first so the refusal never shows another tenant's manager. A store without it is refused, with
   * `AI_TOKENS_NOT_SUPPORTED`, every save that names a manager.
   */
  replaceManaged?(
    budget: Omit<Budget, 'id' | 'createdAt'> & { id?: string; createdAt?: Date },
    managedBy: string
  ): Promise<BudgetReplacement>
  /**
   * Optional. Delete a budget of the tenant and answer the row it deleted, or `null` when the tenant owns no such id. In one atomic
   * write the store refuses with `AI_TOKENS_BUDGET_MANAGED`, deleting nothing, a row whose manager is set and is not `managedBy`;
   * `managedBy` is absent for a call that names none, which is not checked. A store without it is refused, with
   * `AI_TOKENS_NOT_SUPPORTED`, every removal that names a manager.
   */
  removeManaged?(key: BudgetKey, managedBy?: string): Promise<Budget | null>
  /**
   * Optional. Re-anchor a budget and start a fresh window in one atomic write that changes nothing else of the row: no limit, window,
   * policy or manager. It answers the row as stored, or `null` when the tenant owns no such id, and refuses with
   * `AI_TOKENS_BUDGET_MANAGED`, changing nothing, a row whose manager is set and is not `change.managedBy` when that is given. The
   * service uses it for every rotation when the store has it. A store without it is refused, with `AI_TOKENS_NOT_SUPPORTED`, every
   * rotation that names a manager.
   */
  rotate?(key: BudgetKey, change: BudgetRotation): Promise<Budget | null>
  /** Delete a budget of the tenant; a no-op when the tenant owns no such id. */
  remove(key: BudgetKey): Promise<void>
  /** Load one budget of the tenant by id — the rotateWindow/reconcileWindow paths read it (§10.5); `null` when the tenant owns no such id. */
  findBudgetById(key: BudgetKey): Promise<Budget | null>
  /**
   * Every budget for the tenant scoped to the EXACT scope or tenant-wide (§10.3). A
   * single {@link MeteringScope} carries no team/user lineage, so the tenant is the
   * only ancestor resolvable — intermediate ancestors are not matched. Each budget
   * returned consumes independently; a subject-level budget never exempts the tenant cap.
   */
  findMatching(tenantId: string, scope: MeteringScope): Promise<Budget[]>
  /**
   * Atomic multi-dimension conditional consume (§10.8). `false` = a limit would be
   * exceeded. Creates the window row on first touch.
   */
  conditionalConsume(
    budgetId: string,
    windowStart: Date,
    delta: BudgetDelta,
    limits: BudgetLimits
  ): Promise<boolean>
  /** Signed release/adjust of a window's counters (capture delta, release, reverse). */
  adjustWindow(budgetId: string, windowStart: Date, delta: BudgetDelta): Promise<void>
  /**
   * {@link conditionalConsume} once per application, taking a reference for the attempt. `'replayed'` when this
   * application already moved the same window by this very delta and has not been given back since (nothing moves),
   * `'mismatch'` when it moved another window or another delta (nothing moves and no reference is taken), `'refused'`
   * when a limit would be exceeded (nothing moves, and no application or reference is recorded). Concurrent attempts
   * with one application move the window once; the uniqueness of the application, never a read followed by a write,
   * decides which attempt does, and a drop and a take of one application never interleave.
   */
  consumeWindowOnce(
    reference: BudgetReference,
    windowStart: Date,
    delta: BudgetDelta,
    limits: BudgetLimits
  ): Promise<ApplicationOutcome>
  /** {@link adjustWindow} once per application, taking a reference; `'replayed'` and `'mismatch'` as for {@link consumeWindowOnce}. */
  adjustWindowOnce(
    reference: BudgetReference,
    windowStart: Date,
    delta: BudgetDelta
  ): Promise<'applied' | 'replayed' | 'mismatch'>
  /**
   * Make the attempt's reference the committed one: rename it to `row`. When `row` is already held by another attempt of
   * the call, drop the attempt's own instead (`'already'`). `'gone'` when the application exists but the attempt holds no
   * reference on it.
   */
  commitReference(reference: BudgetReference): Promise<CommitOutcome>
  /**
   * Drop the attempt's reference. When it was the last, subtract the application's delta from the window it moved and mark
   * the application given back, so that the same key can be applied again.
   */
  dropReference(reference: BudgetReference): Promise<DropOutcome>
  /**
   * Optional. References that are older than `olderThan`, ordered by `(createdAt, key, budgetId, attempt)` ascending and
   * paged by `after`, each with the window and delta of its application. A store without it leaves the budget-reference
   * sweep inactive.
   */
  findStaleReferences?(query: StaleReferenceQuery): Promise<StaleReference[]>
  /**
   * Optional. Delete an application and its references when every reference left on it is `row` and the application is
   * older than `before`; `false` when it does not exist, is younger, or an attempt still holds a reference on it. It moves
   * no window: the movement stays counted, and only the record that made it replayable goes.
   */
  pruneApplication?(application: BudgetApplication, before: Date): Promise<boolean>
  /**
   * Optional. Delete up to `limit` applications that were given back before `before`, with their references, and return how
   * many. A given-back application no longer holds a movement; only the record of it is left.
   */
  pruneGivenBack?(before: Date, limit: number): Promise<number>
  /**
   * Optional. {@link IBudgetStore.pruneGivenBack} for the applications of every tenant except the named ones: a given-back
   * application belongs to a budget, a budget to one tenant, and a tenant that still owes effects keeps the record a retry of
   * its release needs. An empty list spares nobody. A store without it is paused for every tenant instead, because a store
   * that only knows `pruneGivenBack` cannot spare one.
   */
  pruneGivenBackExcept?(before: Date, limit: number, exceptTenants: string[]): Promise<number>
  /**
   * Optional. The budgets of one tenant, ordered by `(createdAt, id)` ascending and paged by `after`, for the `./admin` reads. It
   * reads only rows of `query.tenantId`. A store that omits it makes `listBudgets` answer `AI_TOKENS_NOT_SUPPORTED`.
   */
  listByTenant?(query: BudgetListQuery): Promise<Budget[]>
  /** A window's current spend, or `null` when it has no row yet. */
  getWindow(budgetId: string, windowStart: Date): Promise<BudgetWindowSpend | null>
  /** Move a budget's active window start (rotateWindow support). */
  setWindowStart(key: BudgetKey, windowStart: Date): Promise<void>
}
