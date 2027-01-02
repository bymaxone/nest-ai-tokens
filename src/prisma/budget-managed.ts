/**
 * @fileoverview The three writes of a budget that a manager may be named on, each one transaction that locks the row of the budget
 * first, judges the tenant and then the manager on the locked row, and only then writes: a budget whose manager is another is refused
 * with `AI_TOKENS_BUDGET_MANAGED` and left as it is, with its windows.
 * @layer prisma
 */

// The class comes from the package entry the host resolves, not from a relative copy (see `budget-replace.ts`).
import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { BudgetKey, BudgetReplacement, BudgetRotation } from '../server'
import { randomUUID } from 'node:crypto'
import type { Budget } from '../shared'
import type { BudgetRow } from './adapter-sql'
import { markCallerRefusal } from '../shared/utils/caller-refusal'
import {
  insertBudgetIfAbsentSql,
  lockBudgetByIdSql,
  lockBudgetForRemovalSql,
  lockBudgetOfTenantSql,
  mapBudgetRow,
  moveAnchorSql,
  setManagerSql,
  updateBudgetSql
} from './budget-rows'
import { removeBudgetSql, removeBudgetWindowsSql, resetWindowSql } from './budget-statements'
import { REPLACE_ATTEMPTS } from './budget-replace'
import type { SqlClient, SqlExecutor } from './raw-client'

/** The budget a managed save writes: the id is the caller's, or new when it is absent. */
export type ManagedDefinition = Omit<Budget, 'id' | 'createdAt'> & { id?: string; createdAt?: Date }

/** The refusal of a call on a budget another manager owns. It does not name the other manager. */
function managed(): AiTokensException {
  return new AiTokensException('AI_TOKENS_BUDGET_MANAGED', undefined, {})
}

/** A row is the manager's to change when it has no manager or the caller is its manager. */
function allows(row: Budget, managedBy: string | undefined): boolean {
  return managedBy === undefined || row.managedBy === undefined || row.managedBy === managedBy
}

/**
 * Create the budget with its manager, or replace the row of the same id and tenant when the manager allows it, in one transaction. A
 * row with no manager is claimed by the save.
 *
 * @param prisma The client the transaction runs on.
 * @param input The budget to save.
 * @param managedBy The manager the caller acts as.
 * @returns The stored budget and the budget it replaced, `null` when it created one.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when the id belongs to another tenant; `AI_TOKENS_BUDGET_MANAGED` when
 *   the budget has another manager.
 */
export async function replaceManagedBudget(
  prisma: SqlClient,
  input: ManagedDefinition,
  managedBy: string
): Promise<BudgetReplacement> {
  const id = input.id ?? randomUUID()
  const callerGaveId = input.id !== undefined
  return await prisma.transaction(async (tx) => {
    for (let attempt = 0; attempt < REPLACE_ATTEMPTS; attempt += 1) {
      const inserted = await tx.query<BudgetRow[]>(insertBudgetIfAbsentSql(id, input))
      if (inserted[0] !== undefined)
        return { budget: await claimed(tx, inserted[0], managedBy), previous: null }
      const held = await tx.query<BudgetRow[]>(lockBudgetByIdSql(id))
      if (held[0] === undefined) continue
      const previous = mapBudgetRow(held[0])
      if (previous.tenantId !== input.tenantId) throw unavailableId(callerGaveId)
      if (!allows(previous, managedBy)) throw managed()
      const updated = await tx.query<BudgetRow[]>(updateBudgetSql(id, input))
      if (updated[0] === undefined) continue
      return { budget: await claimed(tx, updated[0], managedBy), previous }
    }
    throw new AiTokensException('AI_TOKENS_STORE_ERROR', undefined, {})
  })
}

/** Write the manager on the row a save just wrote and answer the row as stored. */
async function claimed(tx: SqlExecutor, row: BudgetRow, managedBy: string): Promise<Budget> {
  const rows = await tx.query<BudgetRow[]>(setManagerSql(row.id, row.tenantId, managedBy))
  return mapBudgetRow(rows[0] ?? row)
}

/** The refusal of an id of another tenant, the same one a save gives: it never says whose. */
function unavailableId(callerGaveId: boolean): AiTokensException {
  const refusal = new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, {
    reason: 'budget id is not available'
  })
  return callerGaveId ? markCallerRefusal(refusal, 'id') : refusal
}

/**
 * Lock the row of `key.id` of the tenant, and answer it when the manager allows the call. The lock statement names the tenant, so a
 * row of another tenant is neither locked nor read and answers `null`, as an unknown id does, before any manager is looked at.
 */
async function lockedOwn(
  tx: SqlExecutor,
  key: BudgetKey,
  managedBy: string | undefined,
  forRemoval: boolean
): Promise<Budget | null> {
  const held = await tx.query<BudgetRow[]>(
    forRemoval
      ? lockBudgetForRemovalSql(key.id, key.tenantId)
      : lockBudgetOfTenantSql(key.id, key.tenantId)
  )
  if (held[0] === undefined) return null
  const row = mapBudgetRow(held[0])
  if (row.tenantId !== key.tenantId) return null
  if (!allows(row, managedBy)) throw managed()
  return row
}

/** Delete the windows of a budget of the tenant and then the budget, in one transaction. */
export async function removeBudgetRows(prisma: SqlClient, key: BudgetKey): Promise<void> {
  await prisma.transaction(async (tx) => {
    await tx.execute(removeBudgetWindowsSql(key.id, key.tenantId))
    await tx.execute(removeBudgetSql(key.id, key.tenantId))
  })
}

/**
 * Remove a budget of the tenant and its windows when the manager allows it, in one transaction that takes the row lock first.
 *
 * @param prisma The client the transaction runs on.
 * @param key The tenant and the id of the budget.
 * @param managedBy The manager the caller acts as, or `undefined` for a caller that names none.
 * @returns The row removed, or `null` when the tenant has no such budget.
 * @throws {AiTokensException} `AI_TOKENS_BUDGET_MANAGED` when the budget has another manager.
 */
export async function removeManagedBudget(
  prisma: SqlClient,
  key: BudgetKey,
  managedBy: string | undefined
): Promise<Budget | null> {
  return await prisma.transaction(async (tx) => {
    const row = await lockedOwn(tx, key, managedBy, true)
    if (row === null) return null
    await tx.execute(removeBudgetWindowsSql(key.id, key.tenantId))
    await tx.execute(removeBudgetSql(key.id, key.tenantId))
    return row
  })
}

/**
 * Move the anchor of a budget of the tenant and start a new window, when the manager allows it, in one transaction: the row is locked,
 * and only its anchor and `updatedAt` are written, so nothing another writer saved is undone.
 *
 * @param prisma The client the transaction runs on.
 * @param key The tenant and the id of the budget.
 * @param change The new anchor, the start of the new window and the manager.
 * @returns The stored budget, or `null` when the tenant has no such budget.
 * @throws {AiTokensException} `AI_TOKENS_BUDGET_MANAGED` when the budget has another manager.
 */
export async function rotateBudget(
  prisma: SqlClient,
  key: BudgetKey,
  change: BudgetRotation
): Promise<Budget | null> {
  return await prisma.transaction(async (tx) => {
    if ((await lockedOwn(tx, key, change.managedBy, false)) === null) return null
    const moved = await tx.query<BudgetRow[]>(moveAnchorSql(key.id, key.tenantId, change.anchorAt))
    await tx.execute(resetWindowSql(key.id, key.tenantId, change.windowStart))
    return moved[0] === undefined ? null : mapBudgetRow(moved[0])
  })
}
