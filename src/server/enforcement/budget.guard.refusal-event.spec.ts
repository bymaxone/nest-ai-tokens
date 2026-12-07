/**
 * @fileoverview The guard's refusal event: a hard budget with no headroom announces `budget.exceeded` with policy `block` before the
 * typed error is thrown, with the closed payload of that event, and a dispatcher that fails never replaces the refusal.
 * @layer server/enforcement
 */

import type { ExecutionContext } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import type { BudgetStatus } from '../../shared'
import type { EventDispatcher } from '../events/event-dispatcher'
import type { BudgetService, MeteringService } from '../services'
import { BudgetGuard } from './budget.guard'
import { RequireBudget } from './decorators'
import { asHttp } from '../../../test/fakes/http-execution-context'

const CONTEXT = {
  tenantId: 'tenant-1',
  scope: { type: 'user' as const, id: 'u1' },
  feature: 'chat.reply'
}
const RESETS = new Date('2026-07-01T00:00:00.000Z')

function status(overrides: Partial<BudgetStatus>): BudgetStatus {
  return {
    budgetId: 'b1',
    window: 'month',
    windowStart: new Date('2026-06-01T00:00:00.000Z'),
    resetsAt: RESETS,
    policy: 'block',
    limit: { nanoUsd: 100n },
    spent: { nanoUsd: 100n, tokens: 7, count: 3 },
    remaining: { nanoUsd: 0n },
    usedFraction: 1,
    ...overrides
  }
}

function build(
  statuses: BudgetStatus[],
  emit: () => Promise<void> | void
): {
  guard: BudgetGuard
  emit: jest.Mock<Promise<void> | void, [string, string, unknown, unknown]>
} {
  const emitter = jest.fn<Promise<void> | void, [string, string, unknown, unknown]>(emit)
  const budgets = { status: () => Promise.resolve(statuses) } as unknown as BudgetService
  const guard = new BudgetGuard(
    budgets,
    {} as unknown as MeteringService,
    new Reflector(),
    { scopeResolver: () => CONTEXT },
    undefined,
    { emit: emitter } as unknown as EventDispatcher
  )
  return { guard, emit: emitter }
}

class Target {
  noop(): undefined {
    return undefined
  }
}

class Estimated {
  @RequireBudget({ feature: 'chat.reply', estimate: { tokens: 10 } })
  run(): undefined {
    return undefined
  }
}

const executionContext = (): ExecutionContext =>
  asHttp({
    getHandler: () => (): void => undefined,
    getClass: () => Target,
    switchToHttp: () => ({ getRequest: () => ({}) })
  })

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    return (error as { getResponse: () => { error: { code: string } } }).getResponse().error.code
  }
  return 'allowed'
}

describe('BudgetGuard — refusal event', () => {
  /** A cost refusal announces the dimension, the limit, the spend and the reset, as `budget.exceeded` with policy `block`. */
  it('emits budget.exceeded with policy block for an exhausted cost budget', async () => {
    const { guard, emit } = build([status({})], () => undefined)
    expect(await codeOf(guard.canActivate(executionContext()))).toBe('AI_TOKENS_BUDGET_EXCEEDED')
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith(
      'ai_tokens.budget.exceeded',
      'tenant-1',
      { type: 'user', id: 'u1' },
      {
        budgetId: 'b1',
        policy: 'block',
        dimension: 'cost',
        limit: { nanoUsd: 100n },
        spent: { nanoUsd: 100n, tokens: 7, count: 3 },
        resetsAt: RESETS
      }
    )
  })

  /** A token or count refusal names its own dimension. */
  it.each([
    ['tokens', { limit: { tokens: 5 } }],
    ['count', { limit: { count: 3 } }]
  ])('names the %s dimension', async (dimension, overrides) => {
    const { guard, emit } = build([status(overrides)], () => undefined)
    expect(await codeOf(guard.canActivate(executionContext()))).toBe('AI_TOKENS_QUOTA_EXCEEDED')
    expect(emit.mock.calls[0]?.[3]).toMatchObject({ dimension })
  })

  /** A request that is allowed announces nothing. */
  it('emits nothing when no hard budget is exhausted', async () => {
    const { guard, emit } = build(
      [status({ spent: { nanoUsd: 10n, tokens: 0, count: 0 } })],
      () => undefined
    )
    expect(await guard.canActivate(executionContext())).toBe(true)
    expect(emit).not.toHaveBeenCalled()
  })

  /** The refusal reaches the caller even when the dispatcher rejects or throws. */
  it.each([
    ['rejects', (): Promise<void> => Promise.reject(new Error('sink down'))],
    [
      'throws',
      (): void => {
        throw new Error('sink down')
      }
    ]
  ])('keeps the refusal when the dispatcher %s', async (_label, emit) => {
    const { guard } = build([status({})], emit)
    expect(await codeOf(guard.canActivate(executionContext()))).toBe('AI_TOKENS_BUDGET_EXCEEDED')
  })

  /** A refused request stops at the guard: nothing reaches the metering service, whose consume-time refusal is the other emitter, so one request announces one refusal. */
  it('never reaches the metering service after a refusal, so the consume-time event cannot fire for the same request', async () => {
    const hold = jest.fn()
    const emitter = jest.fn<Promise<void> | void, [string, string, unknown, unknown]>(
      () => undefined
    )
    const budgets = { status: () => Promise.resolve([status({})]) } as unknown as BudgetService
    const metering = { hold } as unknown as MeteringService
    const guard = new BudgetGuard(
      budgets,
      metering,
      new Reflector(),
      { scopeResolver: () => CONTEXT },
      undefined,
      { emit: emitter } as unknown as EventDispatcher
    )
    const requireBudget = asHttp({
      getHandler: () => Reflect.get(new Estimated(), 'run'),
      getClass: () => Estimated,
      switchToHttp: () => ({ getRequest: () => ({}) })
    })
    expect(await codeOf(guard.canActivate(requireBudget))).toBe('AI_TOKENS_BUDGET_EXCEEDED')
    expect(hold).not.toHaveBeenCalled()
    expect(emitter).toHaveBeenCalledTimes(1)
  })

  /** A guard built without a dispatcher still refuses. */
  it('refuses without a dispatcher', async () => {
    const budgets = { status: () => Promise.resolve([status({})]) } as unknown as BudgetService
    const guard = new BudgetGuard(budgets, {} as unknown as MeteringService, new Reflector(), {
      scopeResolver: () => CONTEXT
    })
    expect(await codeOf(guard.canActivate(executionContext()))).toBe('AI_TOKENS_BUDGET_EXCEEDED')
  })
})
