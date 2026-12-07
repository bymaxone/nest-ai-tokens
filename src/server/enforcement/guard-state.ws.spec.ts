/**
 * @fileoverview Metering over a real WebSocket gateway. One socket carries many messages, so the guard's state belongs to the message
 * it was resolved for and to nothing else on that socket.
 * @layer server/enforcement
 */

import { Module, UseGuards, UseInterceptors } from '@nestjs/common'
import type { INestApplication, Type } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { WsAdapter } from '@nestjs/platform-ws'
import { MessageBody, SubscribeMessage, WebSocketGateway } from '@nestjs/websockets'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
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
import { BudgetGuard } from './budget.guard'
import { Meter, RequireBudget } from './decorators'
import { MeteringInterceptor } from './metering.interceptor'

@WebSocketGateway()
class Gateway {
  @SubscribeMessage('meter')
  @Meter({ feature: 'chat', exposeHeaders: true })
  @UseInterceptors(MeteringInterceptor)
  meter(@MessageBody() _data: unknown): object {
    return { usage: USAGE }
  }

  @SubscribeMessage('guarded')
  @Meter({ feature: 'chat' })
  @RequireBudget({ estimate: ESTIMATE })
  @UseGuards(BudgetGuard)
  @UseInterceptors(MeteringInterceptor)
  guarded(@MessageBody() _data: unknown): object {
    return { usage: USAGE }
  }
}

/** A fresh module per test: the store is built where the module is declared. */
function appModule(): Type {
  @Module({ imports: [meteringModule()], providers: [Gateway] })
  class App {}
  return App
}

describe('metering over WebSocket reads its state only from the guard', () => {
  let app: INestApplication
  let socket: WebSocket

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [appModule()] }).compile()
    app = moduleRef.createNestApplication()
    app.useWebSocketAdapter(new WsAdapter(app))
    await app.listen(0, '127.0.0.1')
    const { port } = (app.getHttpServer() as Server).address() as AddressInfo
    socket = new WebSocket(`ws://127.0.0.1:${String(port)}`)
    await new Promise((resolve, reject) => {
      socket.onopen = resolve
      socket.onerror = reject
    })
    await fund(app)
  })

  afterEach(async () => {
    socket.close()
    await app.close()
  })

  /** Send one message and wait for its answer. */
  const send = (event: string, data: object): Promise<unknown> =>
    new Promise((resolve) => {
      socket.onmessage = (message): void => {
        resolve(JSON.parse(String(message.data)))
      }
      socket.send(JSON.stringify({ event, data }))
    })

  /* The message body is no part of the metering state. */
  it('bills the resolved identity when the message carries an aiTokens field', async () => {
    await send('meter', {
      aiTokens: { status: [], context: { ...payer(OTHER), feature: 'chat' } }
    })
    expect(await account(app, CALLER)).toEqual(metered(1))
    expect(await account(app, OTHER)).toEqual(metered(0))
  })

  /* A later message on the same socket is its own call, not a second capture of the first one's hold. */
  it('does not carry the guard state of one message into the next', async () => {
    await send('guarded', {})
    await send('meter', {})
    expect(await account(app, CALLER)).toEqual(metered(2))
  })
})
