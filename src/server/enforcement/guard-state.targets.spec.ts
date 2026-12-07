/**
 * @fileoverview What `BudgetGuard` and `MeteringInterceptor` do when the first handler argument is not a plain mutable object, and
 * when no guard has run: the guarded call is still enforced and settled from the guard's store, and an unguarded one bills the resolver.
 * @layer server/enforcement
 */

import type { CallHandler, ExecutionContext } from '@nestjs/common'
import { ModuleRef } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import type { TestingModule } from '@nestjs/testing'
import { lastValueFrom, of } from 'rxjs'
import { codeOf } from '../../../test/fakes/metering-interceptor-fixtures'
import {
  account,
  CALLER,
  ESTIMATE,
  fund,
  metered,
  meteringModule,
  payer,
  USAGE
} from '../../../test/fakes/transport-metering'
import { BudgetService } from '../services'
import { BudgetGuard } from './budget.guard'
import { Meter, RequireBudget } from './decorators'
import { MeteringInterceptor } from './metering.interceptor'

class Handlers {
  @Meter({ feature: 'chat' })
  @RequireBudget({ estimate: ESTIMATE })
  guarded(): string {
    return 'guarded'
  }

  @Meter({ feature: 'chat' })
  unguarded(): string {
    return 'unguarded'
  }
}

/** A context of a transport without a request object, with `first` as its first handler argument. */
function contextOf(handler: 'guarded' | 'unguarded', first: unknown): ExecutionContext {
  const args = [first, {}]
  const method = Reflect.get(Handlers.prototype, handler) as unknown
  return {
    getType: () => 'rpc',
    getArgs: () => args,
    getArgByIndex: (index: number) => args[index],
    getHandler: () => method,
    getClass: () => Handlers
  } as unknown as ExecutionContext
}

const served: CallHandler = { handle: () => of({ usage: USAGE }) }

/** Every kind of first argument that refuses a property, and a function, which takes one. */
const TARGETS: [string, unknown][] = [
  ['undefined', undefined],
  ['null', null],
  ['a string', 'text'],
  ['a number', 7],
  ['a boolean', true],
  ['a bigint', 1n],
  ['a symbol', Symbol('first')],
  ['a frozen object', Object.freeze({})],
  ['a function', () => undefined]
]

describe.each(TARGETS)('a first handler argument that is %s', (_kind, first) => {
  let app: TestingModule
  let guard: BudgetGuard
  let interceptor: MeteringInterceptor

  beforeEach(async () => {
    app = await Test.createTestingModule({ imports: [meteringModule()] }).compile()
    await app.init()
    guard = await app.get(ModuleRef).create(BudgetGuard)
    interceptor = await app.get(ModuleRef).create(MeteringInterceptor)
    await fund(app)
  })

  afterEach(async () => {
    await app.close()
  })

  /* The guard passes, and its hold reaches the interceptor through the store. */
  it('is guarded, and the hold is captured once', async () => {
    const context = contextOf('guarded', first)
    await expect(guard.canActivate(context)).resolves.toBe(true)
    await lastValueFrom(interceptor.intercept(context, served))
    expect(await account(app, CALLER)).toEqual(metered(1))
  })

  /* An exhausted budget still refuses the call, and nothing is written for it. */
  it('is refused when the budget is exhausted', async () => {
    await app
      .get(BudgetService)
      .upsertBudget({ ...payer(CALLER), limitNanoUsd: 0n, window: 'total' })
    const error = await guard
      .canActivate(contextOf('guarded', first))
      .catch((thrown: unknown) => thrown)
    expect(codeOf(error)).toBe('AI_TOKENS_BUDGET_EXCEEDED')
    expect((await account(app, CALLER)).rows).toEqual([])
  })

  /* With no guard there is no state, and the resolver names the payer. */
  it('bills the resolved identity when no guard ran', async () => {
    await lastValueFrom(interceptor.intercept(contextOf('unguarded', first), served))
    expect(await account(app, CALLER)).toEqual(metered(1))
  })
})
