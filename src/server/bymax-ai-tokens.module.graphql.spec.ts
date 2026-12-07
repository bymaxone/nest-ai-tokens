/**
 * @fileoverview The module in an application with a code-first GraphQL schema, which walks every provider while it boots.
 * @layer server
 */

import { Module } from '@nestjs/common'
import type { DynamicModule } from '@nestjs/common'
import { ApolloDriver } from '@nestjs/apollo'
import type { ApolloDriverConfig } from '@nestjs/apollo'
import { GraphQLModule, Query, Resolver } from '@nestjs/graphql'
import { Test } from '@nestjs/testing'
import { meteringModule, meteringOptions } from '../../test/fakes/transport-metering'
import { BymaxAiTokensModule } from './bymax-ai-tokens.module'

@Resolver()
class Queries {
  @Query(() => String)
  ping(): string {
    return 'pong'
  }
}

/** Boot an application around the registration, and close it. */
async function boot(registration: DynamicModule): Promise<void> {
  @Module({
    imports: [
      registration,
      GraphQLModule.forRoot<ApolloDriverConfig>({ driver: ApolloDriver, autoSchemaFile: true })
    ],
    providers: [Queries]
  })
  class App {}
  const moduleRef = await Test.createTestingModule({ imports: [App] }).compile()
  const app = moduleRef.createNestApplication()
  await app.init()
  await app.close()
}

describe('the module beside a code-first GraphQL schema', () => {
  /* Options resolved at once. */
  it('boots with forRoot', async () => {
    await expect(boot(meteringModule())).resolves.toBeUndefined()
  })

  /* Options resolved by a factory. */
  it('boots with forRootAsync', async () => {
    const registration = BymaxAiTokensModule.forRootAsync({ useFactory: meteringOptions })
    await expect(boot(registration)).resolves.toBeUndefined()
  })
})
