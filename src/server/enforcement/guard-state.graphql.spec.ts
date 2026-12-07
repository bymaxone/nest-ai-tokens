/**
 * @fileoverview Metering on a real GraphQL app. A root resolver has no parent object, and the guard's hold must still reach the
 * interceptor and be settled.
 * @layer server/enforcement
 */

import { ApolloDriver } from '@nestjs/apollo'
import type { ApolloDriverConfig } from '@nestjs/apollo'
import { Module, UseGuards, UseInterceptors } from '@nestjs/common'
import type { INestApplication, Type } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { GraphQLModule, Query, Resolver } from '@nestjs/graphql'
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
  USAGE
} from '../../../test/fakes/transport-metering'
import { BudgetGuard } from './budget.guard'
import { Meter, RequireBudget } from './decorators'
import { MeteringInterceptor } from './metering.interceptor'

const meterString = { feature: 'chat', exposeHeaders: true, extract: () => USAGE }

@Resolver()
class Queries {
  @Query('guarded')
  @Meter(meterString)
  @RequireBudget({ estimate: ESTIMATE })
  @UseGuards(BudgetGuard)
  @UseInterceptors(MeteringInterceptor)
  guarded(): string {
    return 'ran'
  }

  @Query('statusOnly')
  @Meter(meterString)
  @RequireBudget()
  @UseGuards(BudgetGuard)
  @UseInterceptors(MeteringInterceptor)
  statusOnly(): string {
    return 'ran'
  }

  @Query('meterOnly')
  @Meter(meterString)
  @UseInterceptors(MeteringInterceptor)
  meterOnly(): string {
    return 'ran'
  }
}

/** A fresh module per test: the store is built where the module is declared. */
function appModule(): Type {
  @Module({
    imports: [
      meteringModule(),
      GraphQLModule.forRoot<ApolloDriverConfig>({
        driver: ApolloDriver,
        typeDefs: `
        input Shaped { tenantId: String }
        type Query { guarded: String statusOnly: String meterOnly(aiTokens: Shaped): String }
        `
      })
    ],
    providers: [Queries]
  })
  class App {}
  return App
}

describe('metering on GraphQL reads its state only from the guard', () => {
  let app: INestApplication
  let url: string

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [appModule()] }).compile()
    app = moduleRef.createNestApplication()
    await app.listen(0, '127.0.0.1')
    const { port } = (app.getHttpServer() as Server).address() as AddressInfo
    url = `http://127.0.0.1:${String(port)}/graphql`
    await fund(app)
  })

  afterEach(async () => {
    await app.close()
  })

  const query = async (text: string): Promise<unknown> => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: text })
    })
    return response.json()
  }

  /* Each root query captures its own hold; none is left pending. */
  it('runs a guarded root query and captures its hold', async () => {
    expect(await query('{ guarded }')).toEqual({ data: { guarded: 'ran' } })
    expect(await query('{ guarded }')).toEqual({ data: { guarded: 'ran' } })
    expect(await account(app, CALLER)).toEqual(metered(2))
  })

  /* Two fields of one operation share the context object and not the state. */
  it('keeps the state of two resolvers of one operation apart', async () => {
    expect(await query('{ a: guarded b: statusOnly }')).toEqual({ data: { a: 'ran', b: 'ran' } })
    expect(await account(app, CALLER)).toEqual(metered(2))
  })

  /* Without a guard the resolver names the payer, whatever the arguments say. */
  it('meters a root query with no guard under the resolved identity', async () => {
    const text = `{ meterOnly(aiTokens: { tenantId: "${OTHER}" }) }`
    expect(await query(text)).toEqual({ data: { meterOnly: 'ran' } })
    expect(await account(app, CALLER)).toEqual(metered(1))
    expect(await account(app, OTHER)).toEqual(metered(0))
  })
})
