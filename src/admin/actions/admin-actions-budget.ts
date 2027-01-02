/**
 * @fileoverview The budget actions of the admin plane: save a budget, remove one and force a fresh window. Each parses its parameters in
 * full before it calls the budget service once; the service writes and emits the one `ai_tokens.audit` event, so this layer holds no
 * budget logic. A save and a rotation answer with the stored budget and the status of its window, read once after the write.
 * @layer admin
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type {
  BudgetPolicy,
  BudgetService,
  BudgetWindowKind,
  UpsertBudgetInput
} from '@bymax-one/nest-ai-tokens'
import type { Logger } from '@nestjs/common'
import { budgetActionView } from '../admin-budget-reads'
import { readNow, type AdminReadContext } from '../admin-reads-common'
import { SCOPE_TYPES, oneOf } from '../admin-usage-query'
import { asQuery, hasOtherName, invalid, readParams, text } from '../admin-validation'
import type { BudgetActionView } from '../admin-views.types'
import { actor, money, optionalInstant } from './admin-action-input'

/** What a budget action needs of the module. */
export interface BudgetActionContext {
  /** The budget service, or `null` when the module runs without budgets. */
  readonly budgets: BudgetService | null
  /** The context the status of a window is read in; its `budgets` is `undefined` while budgets are off. */
  readonly read: AdminReadContext
  /** Where the one line of a status that could not be read is written. */
  readonly logger: Logger
}

/** The kinds a window may be named. */
const WINDOW_KINDS: readonly Extract<BudgetWindowKind, string>[] = ['day', 'week', 'month', 'total']

/** The policies a budget may have. */
const POLICIES: readonly BudgetPolicy[] = ['block', 'throttle', 'allow']

/** The service of a module with budgets, or the refusal of one without. */
function requireService(context: BudgetActionContext): BudgetService {
  if (context.read.budgets?.enabled !== true || context.budgets === null) {
    throw new AiTokensException('AI_TOKENS_FEATURE_DISABLED', undefined, { feature: 'budgets' })
  }
  return context.budgets
}

/** A non-null object with no own name outside `members`, or a refusal naming `argument`. */
function shaped(
  argument: string,
  value: unknown,
  members: readonly string[]
): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid(argument)
  if (hasOtherName(value, members)) throw invalid(argument)
  return value as Readonly<Record<string, unknown>>
}

/** A whole number of 0 or more that a count or a token total can hold. */
function whole(argument: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalid(argument)
  }
  return value
}

/** The largest count the `Int` column of a budget holds. */
const MAX_COUNT = 2_147_483_647

/** A count cap the `Int` column can hold; a larger one would reach PostgreSQL and come back as an adapter error. */
function counted(value: unknown): number {
  const count = whole('limit.count', value)
  if (count > MAX_COUNT) throw invalid('limit.count')
  return count
}

/**
 * What one credit is worth for a cap written in credits: the rate of the wallets, or `0n` while they are off, which no credits amount
 * converts at, so such a cap is refused and one in nano-USD is still read.
 */
function rateOf(context: BudgetActionContext): bigint {
  const { wallets } = context.read
  return wallets.enabled ? wallets.creditRateNanoUsd : 0n
}

/** The caps of a budget, as the service takes them; the service decides whether at least one is given. */
function limitsOf(
  context: BudgetActionContext,
  value: unknown
): Pick<UpsertBudgetInput, 'limitNanoUsd' | 'limitTokens' | 'limitCount'> {
  const given = shaped('limit', value, ['amount', 'tokens', 'count'])
  let limitNanoUsd: bigint | undefined
  if (given.amount !== undefined) {
    limitNanoUsd = money('limit.amount', given.amount, rateOf(context))
    if (limitNanoUsd < 0n) throw invalid('limit.amount')
  }
  return {
    ...(limitNanoUsd === undefined ? {} : { limitNanoUsd }),
    ...(given.tokens === undefined ? {} : { limitTokens: whole('limit.tokens', given.tokens) }),
    ...(given.count === undefined ? {} : { limitCount: counted(given.count) })
  }
}

/** The kind of window a caller named: a word, or `{ customSeconds }` whose value the service judges. */
function windowOf(value: unknown): BudgetWindowKind {
  if (typeof value === 'string') return oneOf('window', value, WINDOW_KINDS)
  const given = shaped('window', value, ['customSeconds'])
  if (typeof given.customSeconds !== 'number') throw invalid('window')
  return { customSeconds: given.customSeconds }
}

/** The scope a budget caps. */
function scopeOf(value: unknown): UpsertBudgetInput['scope'] {
  const given = shaped('scope', value, ['type', 'id'])
  return { type: oneOf('scope.type', given.type, SCOPE_TYPES), id: text('scope.id', given.id) }
}

/** The features a budget is limited to; absent means every feature. */
function featuresOf(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw invalid('features')
  return Array.from(value as unknown[], (feature) => text('features', feature))
}

/** The soft thresholds as a list, or a refusal when the value is not one; the service judges each element. */
function thresholdsOf(value: unknown): number[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw invalid('softThresholds')
  return Array.from(value as number[])
}

/** The manager a caller named, as a member of the input; the service judges its form. */
function managerOf(value: unknown): { managedBy?: string } {
  if (value === undefined) return {}
  return { managedBy: text('managedBy', value) }
}

/**
 * The parameters of a save, all checked in form; a value the service judges (a limit's range, a window's seconds, a threshold) is judged there.
 *
 * @param context What the action runs in; its wallets give the rate of a cap written in credits.
 * @param value What the caller gave.
 * @returns The input the service takes.
 */
function readUpsert(context: BudgetActionContext, value: unknown): UpsertBudgetInput {
  const given = readParams(value, [
    'tenantId',
    'id',
    'scope',
    'features',
    'limit',
    'window',
    'anchorAt',
    'expiresAt',
    'softThresholds',
    'policy',
    'actor',
    'managedBy'
  ])
  const features = featuresOf(given.features)
  const anchorAt = optionalInstant('anchorAt', given.anchorAt)
  const expiresAt = optionalInstant('expiresAt', given.expiresAt)
  const softThresholds = thresholdsOf(given.softThresholds)
  return {
    tenantId: text('tenantId', given.tenantId),
    scope: scopeOf(given.scope),
    window: windowOf(given.window),
    ...limitsOf(context, given.limit),
    actor: actor(given.actor),
    ...managerOf(given.managedBy),
    ...(given.id === undefined ? {} : { id: text('id', given.id) }),
    ...(features === undefined ? {} : { features }),
    ...(anchorAt === undefined ? {} : { anchorAt }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(softThresholds === undefined ? {} : { softThresholds }),
    ...(given.policy === undefined ? {} : { policy: oneOf('policy', given.policy, POLICIES) })
  }
}

/**
 * Create a budget, or replace the one with the given `id`: what the call omits is cleared, not kept.
 * Pass `managedBy` from the host's verified server context, never from a request body, as the `actor`: a budget another manager holds is
 * refused, and a call that names none skips the check.
 *
 * @param context What the action runs in.
 * @param value A `UpsertBudgetParams`.
 * @returns The stored budget and the status of its window.
 *
 * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED` without budgets, `AI_TOKENS_INVALID_QUERY` for a parameter of the wrong form, and also for a value out of range (naming `limit`, `limit.amount`, `limit.tokens`, `limit.count`, `window.customSeconds`,
 * `softThresholds`, `policy` or `managedBy`) and for an id another tenant holds (naming `id`); `AI_TOKENS_BUDGET_MANAGED` (403) for a budget another manager holds, which changes nothing;
 * `AI_TOKENS_NOT_SUPPORTED` when `managedBy` is named over a store without `replaceManaged`.
 */
export async function upsertBudget(
  context: BudgetActionContext,
  value: unknown
): Promise<BudgetActionView> {
  const service = requireService(context)
  const budget = await asQuery(() => service.upsertBudget(readUpsert(context, value)))
  return budgetActionView(context.read, context.logger, budget)
}

/**
 * Remove a budget. Removing one the tenant does not have, which includes one of another tenant, writes nothing and records no audit event.
 * Pass `managedBy` from the host's verified server context, never from a request body, as the `actor`: a budget another manager holds is
 * refused, and a call that names none skips the check. A removal never claims a budget.
 *
 * @param context What the action runs in.
 * @param value `tenantId`, `budgetId`, `actor` and optionally `managedBy`.
 * @returns The id, and whether the budget existed and was removed.
 * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED` without budgets and `AI_TOKENS_INVALID_QUERY` for a parameter of the wrong form; `AI_TOKENS_BUDGET_MANAGED` (403) for a budget another manager holds; `AI_TOKENS_NOT_SUPPORTED` when `managedBy` is named over a store without `removeManaged`.
 */
export async function removeBudget(
  context: BudgetActionContext,
  value: unknown
): Promise<{ readonly budgetId: string; readonly removed: boolean }> {
  const service = requireService(context)
  const given = readParams(value, ['tenantId', 'budgetId', 'actor', 'managedBy'])
  const tenantId = text('tenantId', given.tenantId)
  const budgetId = text('budgetId', given.budgetId)
  const by = actor(given.actor)
  const removed = await asQuery(() =>
    service.removeBudget(budgetId, tenantId, { actor: by, ...managerOf(given.managedBy) })
  )
  return { budgetId, removed }
}

/**
 * Force a fresh window now, or at `newWindowStart` (not later than now), and re-anchor the budget. A store with `rotate` moves the anchor and
 * starts the window in one write that changes nothing else of the row; a store without it makes two writes, the budget with its new anchor and
 * then the start of the window, so a failure between them leaves the anchor moved, the window not and no audit event: repeat the call with the
 * same `newWindowStart` to complete it. Pass `managedBy` from the host's verified server context, never from a request body, as the `actor`: a
 * budget another manager holds is refused, and a call that names none skips the check. A rotation never claims a budget.
 *
 * @param context What the action runs in.
 * @param value `tenantId`, `budgetId`, `actor` and optionally `newWindowStart` and `managedBy`.
 * @returns The re-anchored budget and the status of its new window.
 * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED` without budgets, `AI_TOKENS_INVALID_QUERY` for a parameter of the wrong form and for a
 * budget the tenant does not have (naming `budgetId`); `AI_TOKENS_BUDGET_MANAGED` (403) for a budget another manager holds; `AI_TOKENS_NOT_SUPPORTED` when `managedBy` is named over a store without `rotate`.
 */
export async function rotateBudgetWindow(
  context: BudgetActionContext,
  value: unknown
): Promise<BudgetActionView> {
  const service = requireService(context)
  const given = readParams(value, ['tenantId', 'budgetId', 'newWindowStart', 'actor', 'managedBy'])
  const tenantId = text('tenantId', given.tenantId)
  const budgetId = text('budgetId', given.budgetId)
  const newWindowStart = optionalInstant('newWindowStart', given.newWindowStart)
  if (newWindowStart !== undefined && newWindowStart.getTime() > readNow(context.read).getTime()) {
    throw invalid('newWindowStart')
  }
  const by = actor(given.actor)
  const budget = await asQuery(() =>
    service.rotateWindow(budgetId, tenantId, newWindowStart, {
      actor: by,
      ...managerOf(given.managedBy)
    })
  )
  return budgetActionView(context.read, context.logger, budget)
}
