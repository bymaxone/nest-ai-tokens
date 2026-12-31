/**
 * @fileoverview The two saves of a budget: the one-statement upsert, and the one-transaction replace that also answers the budget it
 * replaced, by inserting the row or locking and updating the row of the same id, so that the budget it reports as replaced is the row
 * its own update changed.
 * @layer prisma
 */

// The class comes from the package entry the host resolves, not from a relative copy: the server's `instanceof AiTokensException`
// guards would stop matching an error built from a second copy.
import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { BudgetReplacement } from '../server'
import { markCallerRefusal } from '../shared/utils/caller-refusal'
import type { Budget } from '../shared'
import type { BudgetRow } from './adapter-sql'
import {
  insertBudgetIfAbsentSql,
  lockBudgetByIdSql,
  mapBudgetRow,
  updateBudgetSql,
  upsertBudgetSql
} from './budget-rows'
import type { SqlClient } from './raw-client'

/** How many times the insert is tried when the row it finds is removed before it can be locked. */
export const REPLACE_ATTEMPTS = 3

/** The refusal of an id that belongs to another tenant: it never says whose, and nothing was written. */
function unavailableId(callerGaveId: boolean): AiTokensException {
  const refusal = new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, {
    reason: 'budget id is not available'
  })
  // With no id given by the caller, no row is a fault of the store.
  return callerGaveId ? markCallerRefusal(refusal, 'id') : refusal
}

/**
 * Create the budget, or take over the row of the same id when it belongs to the same tenant, in one statement.
 *
 * @param prisma The client the statement runs on.
 * @param id The id of the budget, new when the caller gave none.
 * @param input The budget to save; `createdAt` is written only when the row is created.
 * @param callerGaveId Whether `id` came from the caller.
 * @returns The stored budget.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when the id belongs to another tenant.
 */
export async function upsertBudgetRow(
  prisma: SqlClient,
  id: string,
  input: Omit<Budget, 'id' | 'createdAt'> & { createdAt?: Date },
  callerGaveId: boolean
): Promise<Budget> {
  const rows = await prisma.query<BudgetRow[]>(upsertBudgetSql(id, input))
  if (rows[0] === undefined) throw unavailableId(callerGaveId)
  return mapBudgetRow(rows[0])
}

/**
 * Create the budget, or replace the row of the same id that belongs to the same tenant, in one transaction.
 *
 * The insert leaves an existing row alone; a row it does not insert is locked with `FOR NO KEY UPDATE` by id (it waits for another save, but not for the inserts of windows and applications of the budget, whose foreign keys take a key-share lock), so a second save of the
 * same id waits for the first and then reads the row the first wrote. A statement of a transaction sees what has been committed
 * when it starts (the default `READ COMMITTED` level of the host's client), which is what makes that read and the retry see a
 * row another transaction has just committed or removed. Under `REPEATABLE READ` or `SERIALIZABLE` the losing transaction
 * ends at once, on the first attempt, with a serialization failure (`40001`), surfacing as `AI_TOKENS_STORE_UNAVAILABLE`, a failure the
 * caller may retry: measured on PostgreSQL, a save that races another save of the same id, and a save of a row another transaction
 * updated or removed after the snapshot, both end that way, and a budget is never created twice.
 *
 * @param prisma The client the transaction runs on.
 * @param id The id of the budget, new when the caller gave none.
 * @param input The budget to save; `createdAt` is written only when the row is created.
 * @param callerGaveId Whether `id` came from the caller, who is then told when it belongs to another tenant.
 * @returns The stored budget, and the budget it replaced or `null` when it created one.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when the id belongs to another tenant; `AI_TOKENS_STORE_ERROR` when the
 * row kept being removed between the insert and the lock.
 */
export async function replaceBudgetWithin(
  prisma: SqlClient,
  id: string,
  input: Omit<Budget, 'id' | 'createdAt'> & { createdAt?: Date },
  callerGaveId: boolean
): Promise<BudgetReplacement> {
  return await prisma.transaction(async (tx) => {
    for (let attempt = 0; attempt < REPLACE_ATTEMPTS; attempt += 1) {
      const inserted = await tx.query<BudgetRow[]>(insertBudgetIfAbsentSql(id, input))
      if (inserted[0] !== undefined) return { budget: mapBudgetRow(inserted[0]), previous: null }
      const held = await tx.query<BudgetRow[]>(lockBudgetByIdSql(id))
      if (held[0] === undefined) continue
      const previous = mapBudgetRow(held[0])
      if (previous.tenantId !== input.tenantId) throw unavailableId(callerGaveId)
      const updated = await tx.query<BudgetRow[]>(updateBudgetSql(id, input))
      if (updated[0] === undefined) continue
      return { budget: mapBudgetRow(updated[0]), previous }
    }
    throw new AiTokensException('AI_TOKENS_STORE_ERROR', undefined, {})
  })
}
