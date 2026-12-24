/**
 * @fileoverview The budget reads of the admin layer: the budgets of one tenant with the status of the window each is in, and one budget by id.
 * Each read checks the module has budgets, checks its arguments, checks the store has the method it needs, and only then reads. A read never
 * writes: it works out the current window from the budget and the clock and never rotates, creates or adjusts one.
 * @layer admin
 */

import { ADMIN_MEMBERS } from './admin-members'
import { SCOPE_TYPES, oneOf } from './admin-usage-query'
import { budgetAfter, budgetPosition, budgetView, currentWindowStart } from './admin-budget-views'
import { decodeCursor, encodeCursor, queryId } from './admin-cursor'
import {
  bounded,
  creditFormatOf,
  foreignRow,
  readNow,
  requireBudgets,
  requireMethod,
  storeFailed
} from './admin-reads-common'
import type { AdminReadContext } from './admin-reads-common'
import { abortSignal, invalid, pageLimit, readParams, text } from './admin-validation'
import type { AdminPage, BudgetActionView, BudgetView } from './admin-views.types'
import type { Logger } from '@nestjs/common'
import { logEvent } from '../server/utils/log-event'
import { LOG_EVENTS } from '../server/utils/log-events'
import { settled } from '@bymax-one/nest-ai-tokens'
import type { Budget } from '@bymax-one/nest-ai-tokens'

/** What a read of the spend of one window asks of the store. */
type WindowReader = NonNullable<AdminReadContext['store']['getWindow']>

/**
 * The view of a budget with the spend of the window it is in at `now`.
 *
 * @param context The context of the read.
 * @param getWindow The store's read of a window.
 * @param budget What the store returned.
 * @param now The instant the window is judged at.
 * @returns The view; a window with no row yet shows zero spend.
 */
async function withStatus(
  context: AdminReadContext,
  getWindow: WindowReader,
  budget: Budget,
  now: Date
): Promise<BudgetView> {
  const windowStart = currentWindowStart(budget, now)
  const spend = await settled(getWindow(budget.id, windowStart))
  return budgetView(budget, windowStart, spend, creditFormatOf(context))
}

/**
 * The views of a page of budgets, one at a time. The store is asked to leave expired budgets out and the core does not
 * trust it to: a budget it still returned, whose `expiresAt` is at or before `now`, is dropped here unless expired ones are asked for.
 */
async function shownViews(
  context: AdminReadContext,
  getWindow: WindowReader,
  page: readonly Budget[],
  includeExpired: boolean,
  now: Date,
  stop: AbortSignal
): Promise<BudgetView[]> {
  const items: BudgetView[] = []
  for (const budget of page) {
    const ended = budget.expiresAt !== undefined && budget.expiresAt.getTime() <= now.getTime()
    if (ended && !includeExpired) continue
    stop.throwIfAborted()
    items.push(await withStatus(context, getWindow, budget, now))
  }
  return items
}

/**
 * One page of the budgets of one tenant, oldest first, each with the status of its current window.
 *
 * @param context The context of the read.
 * @param given `tenantId`, and optionally `scopeType`, `scopeId`, `feature`, `includeExpired`, `limit`, `cursor` and `signal`.
 * @returns The page; a budget whose window has no row yet shows zero spend, and an expired budget is left out unless `includeExpired`. The core drops expired rows after the store's page, so a page can hold fewer than `limit` items, even none, and still carry a `nextCursor`.
 * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED`, `AI_TOKENS_INVALID_QUERY`, `AI_TOKENS_LIMIT_EXCEEDED`,
 * `AI_TOKENS_NOT_SUPPORTED` or `AI_TOKENS_STORE_UNAVAILABLE`.
 */
export async function listBudgets(
  context: AdminReadContext,
  given: unknown
): Promise<AdminPage<BudgetView>> {
  requireBudgets(context)
  const input = readParams(given, ADMIN_MEMBERS.budgets)
  const tenantId = text('tenantId', input.tenantId)
  const filter = {
    scopeType:
      input.scopeType === undefined ? undefined : oneOf('scopeType', input.scopeType, SCOPE_TYPES),
    scopeId: input.scopeId === undefined ? undefined : text('scopeId', input.scopeId),
    feature: input.feature === undefined ? undefined : text('feature', input.feature)
  }
  const includeExpired = input.includeExpired ?? false
  if (typeof includeExpired !== 'boolean') throw invalid('includeExpired')
  const limit = pageLimit(input.limit, context.bounds)
  const signal = abortSignal(input.signal)
  const id = queryId({ read: 'budgets', tenantId, includeExpired, ...filter })
  const after = input.cursor === undefined ? undefined : budgetAfter(decodeCursor(input.cursor, id))
  const fetchPage = requireMethod(context.store, 'listByTenant')
  const getWindow = requireMethod(context.store, 'getWindow')
  const now = readNow(context)
  const query = {
    tenantId,
    ...(filter.scopeType === undefined ? {} : { scopeType: filter.scopeType }),
    ...(filter.scopeId === undefined ? {} : { scopeId: filter.scopeId }),
    ...(filter.feature === undefined ? {} : { feature: filter.feature }),
    includeExpired,
    now,
    limit: limit + 1,
    ...(after === undefined ? {} : { after })
  }
  return bounded(context, signal, async (stop) => {
    const rows = await settled(fetchPage(query))
    if (rows.some((row) => row.tenantId !== tenantId)) throw foreignRow()
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    const items = await shownViews(context, getWindow, page, includeExpired, now, stop)
    return {
      items,
      nextCursor:
        rows.length > limit && last !== undefined ? encodeCursor(id, budgetPosition(last)) : null
    }
  })
}

/**
 * One budget of one tenant with the status of its current window.
 *
 * @param context The context of the read.
 * @param given `tenantId`, `budgetId` and optionally `signal`.
 * @returns The budget, or `null` when the tenant has none with that id, which includes the id of another tenant's budget.
 * @throws {AiTokensException} As {@link listBudgets}, with the store method `findBudgetById`.
 */
export async function getBudget(
  context: AdminReadContext,
  given: unknown
): Promise<BudgetView | null> {
  requireBudgets(context)
  const input = readParams(given, ADMIN_MEMBERS.budget)
  const tenantId = text('tenantId', input.tenantId)
  const budgetId = text('budgetId', input.budgetId)
  const signal = abortSignal(input.signal)
  const find = requireMethod(context.store, 'findBudgetById')
  const getWindow = requireMethod(context.store, 'getWindow')
  const now = readNow(context)
  return bounded(context, signal, async (stop) => {
    const budget = await settled(find({ tenantId, id: budgetId }))
    if (budget === null) return null
    if (budget.tenantId !== tenantId) throw foreignRow()
    if (budget.id !== budgetId) throw storeFailed()
    stop.throwIfAborted()
    return withStatus(context, getWindow, budget, now)
  })
}

/**
 * The view an admin budget action answers with: the budget a write stored, and the status of the window it is in now. The write has
 * already happened, so a window that cannot be read never fails the action: the status is `null`, one log line names the budget id (no
 * figures), and nothing is retried. A window with no row yet is not a failure and shows zero spend.
 *
 * @param context The context of the read; its store, clock and bound are used.
 * @param logger The logger the one line is written to.
 * @param budget The budget the service stored.
 * @returns The view, with `status: null` when the window read threw, ran past the bound, or the store has no `getWindow`.
 */
export async function budgetActionView(
  context: AdminReadContext,
  logger: Logger,
  budget: Budget
): Promise<BudgetActionView> {
  try {
    const getWindow = requireMethod(context.store, 'getWindow')
    return await bounded(context, undefined, () =>
      withStatus(context, getWindow, budget, readNow(context))
    )
  } catch {
    logEvent(
      logger,
      LOG_EVENTS.adminBudgetStatusUnavailable,
      'the window of a budget could not be read',
      {
        budgetId: budget.id
      }
    )
    const windowStart = currentWindowStart(budget, readNow(context))
    return { ...budgetView(budget, windowStart, null, creditFormatOf(context)), status: null }
  }
}
