/**
 * @fileoverview Metering over a real TCP microservice. The message data is the first handler argument there, and the metering state
 * comes from `BudgetGuard` or from the `scopeResolver`, whatever that data contains.
 * @layer server/enforcement
 */

import { Controller, Injectable, Module, UseGuards, UseInterceptors } from '@nestjs/common'
import type { CanActivate, ExecutionContext, INestApplication, Type } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { ClientProxyFactory, MessagePattern, Payload, Transport } from '@nestjs/microservices'
import type { ClientProxy, TcpOptions } from '@nestjs/microservices'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { firstValueFrom } from 'rxjs'
import {
  account,
  CALLER,
  ESTIMATE,
  fund,
  metered,
  meteringModule,
  OTHER,
  payer,
  USAGE
} from '../../../test/fakes/transport-metering'
import { MeteringService } from '../services'
import { BudgetGuard } from './budget.guard'
import { Meter, RequireBudget } from './decorators'
import { MeteringInterceptor } from './metering.interceptor'

const seenByHandler: unknown[] = []

/** A host guard that leaves the message data closed to writes before the budget guard runs. */
@Injectable()
class FreezeData implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    Object.freeze(context.switchToRpc().getData())
    return true
  }
}

@Controller()
class Handlers {
  @MessagePattern('meter')
  @Meter({ feature: 'chat', exposeHeaders: true })
  @UseInterceptors(MeteringInterceptor)
  meter(@Payload() _data: unknown): object {
    return { usage: USAGE }
  }

  @MessagePattern('meter-throws')
  @Meter({ feature: 'chat' })
  @UseInterceptors(MeteringInterceptor)
  meterThrows(@Payload() _data: unknown): never {
    throw new Error('handler failed')
  }

  @MessagePattern('guarded')
  @Meter({ feature: 'chat' })
  @RequireBudget({ estimate: ESTIMATE })
  @UseGuards(BudgetGuard)
  @UseInterceptors(MeteringInterceptor)
  guarded(@Payload() data: { aiTokens?: { context: { tenantId: string } } }): object {
    seenByHandler.push(data.aiTokens?.context.tenantId)
    return { usage: USAGE }
  }

  @MessagePattern('guarded-frozen')
  @Meter({ feature: 'chat' })
  @RequireBudget({ estimate: ESTIMATE })
  @UseGuards(FreezeData, BudgetGuard)
  @UseInterceptors(MeteringInterceptor)
  guardedFrozen(@Payload() _data: unknown): object {
    return { usage: USAGE }
  }
}

/** A fresh module per test: the store is built where the module is declared. */
function appModule(): Type {
  @Module({ imports: [meteringModule()], controllers: [Handlers] })
  class App {}
  return App
}

/** A port nothing is listening on. */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

describe('metering over RPC reads its state only from the guard', () => {
  let app: INestApplication
  let client: ClientProxy

  beforeEach(async () => {
    const options = { host: '127.0.0.1', port: await freePort() }
    const moduleRef = await Test.createTestingModule({ imports: [appModule()] }).compile()
    const server: TcpOptions = { transport: Transport.TCP, options }
    app = moduleRef.createNestApplication()
    app.connectMicroservice<TcpOptions>(server)
    await app.startAllMicroservices()
    await app.init()
    client = ClientProxyFactory.create({ transport: Transport.TCP, options })
    await fund(app)
    seenByHandler.length = 0
  })

  afterEach(async () => {
    client.close()
    await app.close()
  })

  const send = (pattern: string, data: object): Promise<unknown> =>
    firstValueFrom(client.send(pattern, data))

  /** Message data shaped like the guard's state, naming the other tenant. */
  const shaped = (extra: object = {}, hold?: object): object => ({
    aiTokens: {
      status: [],
      context: { ...payer(OTHER), feature: 'chat', ...extra },
      ...(hold !== undefined ? { hold } : {})
    }
  })

  /** A pending hold of the other tenant, as data that survives JSON. */
  const otherHold = async (): Promise<object> => {
    const hold = await app.get(MeteringService).hold({ ...payer(OTHER), feature: 'chat' }, ESTIMATE)
    return { ...hold, estimatedCostNanoUsd: undefined }
  }

  /* With no guard bound, the resolver names the payer, not a field of the message. */
  it('bills the resolved identity when the data carries an aiTokens field', async () => {
    await send('meter', shaped())
    expect(await account(app, CALLER)).toEqual(metered(1))
    expect(await account(app, OTHER)).toEqual(metered(0))
  })

  /* An idempotency key in the message is not the call's key: two calls are two records. */
  it('takes no idempotency key from the data', async () => {
    await send('meter', shaped({ idempotencyKey: 'same' }))
    await send('meter', shaped({ idempotencyKey: 'same' }))
    expect(await account(app, CALLER)).toEqual(metered(2))
    expect(await account(app, OTHER)).toEqual(metered(0))
  })

  /* A hold named in the message is not settled by it. */
  it('does not capture a hold named in the data', async () => {
    await send('meter', shaped({}, await otherHold()))
    expect((await account(app, OTHER)).rows).toEqual(['pending'])
    expect(await account(app, CALLER)).toEqual(metered(1))
  })

  /* Nor released by it when the handler fails. */
  it('does not release a hold named in the data', async () => {
    await expect(send('meter-throws', shaped({}, await otherHold()))).rejects.toBeDefined()
    expect((await account(app, OTHER)).rows).toEqual(['pending'])
    expect((await account(app, CALLER)).rows).toEqual([])
  })

  /* With the guard bound, its hold is captured and the handler still reads its state on the data. */
  it('captures the hold of the guard and shows the handler the guard state', async () => {
    await send('guarded', shaped())
    expect(await account(app, CALLER)).toEqual(metered(1))
    expect(await account(app, OTHER)).toEqual(metered(0))
    expect(seenByHandler).toEqual([CALLER])
  })

  /* Data that refuses the copy does not fail the call or leave the hold behind. */
  it('captures the hold when the data cannot be written to', async () => {
    await send('guarded-frozen', {})
    expect(await account(app, CALLER)).toEqual(metered(1))
  })
})
