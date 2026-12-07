/**
 * @fileoverview Metering over real HTTP. The guard's state reaches the interceptor, and neither the body, a header nor a property set
 * on the request by other code stands in for it.
 * @layer server/enforcement
 */

import { Body, Controller, Module, Post, UseGuards, UseInterceptors } from '@nestjs/common'
import type { INestApplication, NestMiddleware, Type } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import {
  account,
  CALLER,
  ESTIMATE,
  fund,
  FUNDS,
  metered,
  meteringModule,
  OTHER,
  USAGE
} from '../../../test/fakes/transport-metering'
import { BudgetGuard } from './budget.guard'
import { Meter, RequireBudget } from './decorators'
import { MeteringInterceptor } from './metering.interceptor'

const SHAPED = {
  status: [],
  context: { tenantId: OTHER, scope: { type: 'tenant', id: OTHER }, feature: 'chat' }
}

@Controller()
class Handlers {
  @Post('meter')
  @Meter({ feature: 'chat' })
  @UseInterceptors(MeteringInterceptor)
  meter(@Body() _body: unknown): object {
    return { usage: USAGE }
  }

  @Post('guarded')
  @Meter({ feature: 'chat', exposeHeaders: true })
  @RequireBudget({ estimate: ESTIMATE })
  @UseGuards(BudgetGuard)
  @UseInterceptors(MeteringInterceptor)
  guarded(@Body() _body: unknown): object {
    return { usage: USAGE }
  }
}

/** A fresh module per test: the store is built where the module is declared. */
function appModule(): Type {
  @Module({ imports: [meteringModule()], controllers: [Handlers] })
  class App {}
  return App
}

/** Host code that sets `aiTokens` on the request when a header asks for it. */
const plant: NestMiddleware['use'] = (
  request: { headers: Record<string, string>; aiTokens?: object },
  _response,
  next
) => {
  if (request.headers['x-plant'] === '1') request.aiTokens = SHAPED
  next()
}

describe('metering over HTTP reads its state only from the guard', () => {
  let app: INestApplication
  let url: string

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [appModule()] }).compile()
    app = moduleRef.createNestApplication()
    app.use(plant)
    await app.listen(0, '127.0.0.1')
    url = `http://127.0.0.1:${((app.getHttpServer() as Server).address() as AddressInfo).port.toString()}`
    await fund(app)
  })

  afterEach(async () => {
    await app.close()
  })

  const post = (path: string, headers: Record<string, string> = {}): Promise<Response> =>
    fetch(`${url}/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ aiTokens: SHAPED })
    })

  /* The body is the handler's input and no part of the metering state. */
  it('bills the resolved identity when the body carries an aiTokens field', async () => {
    expect((await post('meter')).status).toBe(201)
    expect(await account(app, CALLER)).toEqual(metered(1))
    expect(await account(app, OTHER)).toEqual(metered(0))
  })

  /* A property other code put on the request is not the guard's state. */
  it('does not read an aiTokens property the guard did not set', async () => {
    expect((await post('meter', { 'x-plant': '1' })).status).toBe(201)
    expect(await account(app, CALLER)).toEqual(metered(1))
    expect(await account(app, OTHER)).toEqual(metered(0))
  })

  /* The guard's hold is captured and its status, read before the hold, feeds the response headers. */
  it('captures the hold of the guard and sets the budget headers', async () => {
    const response = await post('guarded', { 'x-plant': '1' })
    expect(response.headers.get('x-ai-tokens-budget-remaining')).toBe(String(FUNDS))
    expect(await account(app, CALLER)).toEqual(metered(1))
    expect(await account(app, OTHER)).toEqual(metered(0))
  })
})
