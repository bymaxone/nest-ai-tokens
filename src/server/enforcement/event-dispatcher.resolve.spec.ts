/**
 * @fileoverview The guard and the interceptor as a host references them: `@UseGuards(BudgetGuard)` and `@UseInterceptors(MeteringInterceptor)`
 * make Nest build both classes in the host module, which sees only what the library module exports. A dispatcher the module does not export
 * resolves to `undefined` there (the parameter is optional), so the refusal and the failed release would never be announced. The classes are
 * built here by Nest from the real `forRoot` and the real `forRootAsync`, with nothing mocked between the HTTP request and the event sink.
 * @layer server/enforcement
 */

import { Controller, Get, Module, UseGuards, UseInterceptors } from '@nestjs/common'
import type { DynamicModule, ExecutionContext, INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { makeFullStore } from '../../../test/fakes/full-store'
import { putPrice } from '../../../test/fakes/put-price'
import type { AiTokensEvent } from '../../shared'
import { BymaxAiTokensModule } from '../bymax-ai-tokens.module'
import { SELF_DECLARED_DEPS_METADATA, OPTIONAL_DEPS_METADATA } from '@nestjs/common/constants'
import { BudgetService } from '../services'
import { BudgetGuard } from './budget.guard'
import { Meter, RequireBudget } from './decorators'
import { MeteringInterceptor } from './metering.interceptor'

@Controller('probe')
@UseGuards(BudgetGuard)
@UseInterceptors(MeteringInterceptor)
class ProbeController {
  @Get('refused')
  refused(): string {
    return 'ok'
  }

  @Get('failing')
  @Meter({ feature: 'chat.reply' })
  @RequireBudget({
    estimate: {
      inputTokens: 10,
      maxOutputTokens: 10,
      provider: 'openai',
      model: 'gpt-5',
      operation: 'chat'
    }
  })
  failing(): string {
    throw new Error('handler exploded')
  }
}

@Module({ controllers: [ProbeController] })
class HostModule {}

/** The caller is named by a header, so one library module serves a payer with an exhausted budget and a payer with none. */
function scopeOf(headers: Record<string, string | undefined>): {
  tenantId: string
  scope: { type: 'user'; id: string }
  feature: string
} {
  return {
    tenantId: 'tenant-1',
    scope: { type: 'user', id: headers['x-user'] ?? 'nobody' },
    feature: 'chat.reply'
  }
}

type EntryPoint = 'forRoot' | 'forRootAsync'

/** The library module registered through the synchronous or the asynchronous entry point, with the same options. */
function libraryModule(
  entry: EntryPoint,
  delivered: AiTokensEvent[],
  store: ReturnType<typeof makeFullStore>
): DynamicModule {
  const options = {
    store,
    budgets: {},
    pricing: { seedFromSnapshot: false },
    events: {
      emitter: false as const,
      sink: {
        deliver: (event: AiTokensEvent) => {
          delivered.push(event)
          return Promise.resolve()
        }
      }
    },
    scopeResolver: (executionContext: ExecutionContext) =>
      scopeOf(
        executionContext
          .switchToHttp()
          .getRequest<{ headers: Record<string, string | undefined> }>().headers
      )
  }
  return entry === 'forRoot'
    ? BymaxAiTokensModule.forRoot(options)
    : BymaxAiTokensModule.forRootAsync({ useFactory: () => Promise.resolve(options) })
}

async function boot(
  entry: EntryPoint,
  delivered: AiTokensEvent[]
): Promise<{ app: INestApplication; store: ReturnType<typeof makeFullStore> }> {
  const store = makeFullStore()
  const moduleRef = await Test.createTestingModule({
    imports: [libraryModule(entry, delivered, store), HostModule]
  }).compile()
  const app = moduleRef.createNestApplication()
  app.useLogger(false)
  await app.listen(0, '127.0.0.1')
  return { app, store }
}

describe.each<EntryPoint>(['forRoot', 'forRootAsync'])(
  'BudgetGuard and MeteringInterceptor built in a host module, registered with %s',
  (entry) => {
    /** A hard budget with no headroom refuses the request with a 429 and, because the host-built guard resolves the dispatcher, announces `budget.exceeded` with policy `block`. */
    it('announces the guard refusal as budget.exceeded with policy block', async () => {
      const delivered: AiTokensEvent[] = []
      const { app } = await boot(entry, delivered)
      try {
        await app.get(BudgetService).upsertBudget({
          tenantId: 'tenant-1',
          scope: { type: 'user', id: 'blocked' },
          window: 'month',
          limitCount: 1
        })
        await app
          .get(BudgetService)
          .consume(
            { tenantId: 'tenant-1', scope: { type: 'user', id: 'blocked' }, feature: 'chat.reply' },
            { nanoUsd: 0n, tokens: 0, count: 1 }
          )
        const response = await fetch(`${await app.getUrl()}/probe/refused`, {
          headers: { 'x-user': 'blocked' }
        })
        expect(response.status).toBe(429)
        expect(
          delivered.filter((event) => event.type === 'ai_tokens.budget.exceeded')
        ).toHaveLength(1)
        expect(delivered.find((event) => event.type === 'ai_tokens.budget.exceeded')).toMatchObject(
          { tenantId: 'tenant-1', data: { policy: 'block', dimension: 'count' } }
        )
      } finally {
        await app.close()
      }
    })

    /** A hold the interceptor cannot release after a handler error is announced as `hold.release_failed`, and the caller still gets the handler's own 500. */
    it('announces a failed release as hold.release_failed and keeps the handler error', async () => {
      const delivered: AiTokensEvent[] = []
      const { app, store } = await boot(entry, delivered)
      try {
        await putPrice(store, {
          provider: 'openai',
          model: 'gpt-5',
          operation: 'chat',
          inputNanoUsdPerMillion: 1_250_000_000n,
          outputNanoUsdPerMillion: 10_000_000_000n,
          effectiveFrom: new Date(0)
        })
        const transition = store.transition.bind(store)
        jest
          .spyOn(store, 'transition')
          .mockImplementation((id, from, to, ...rest) =>
            to === 'released'
              ? Promise.reject(Object.assign(new Error('store down'), { code: 'STORE_DOWN' }))
              : transition(id, from, to, ...rest)
          )
        const response = await fetch(`${await app.getUrl()}/probe/failing`, {
          headers: { 'x-user': 'free' }
        })
        expect(response.status).toBe(500)
        expect(
          delivered.filter((event) => event.type === 'ai_tokens.hold.release_failed')
        ).toHaveLength(1)
        expect(
          delivered.find((event) => event.type === 'ai_tokens.hold.release_failed')
        ).toMatchObject({ tenantId: 'tenant-1', data: { errorCode: 'STORE_DOWN' } })
      } finally {
        jest.restoreAllMocks()
        await app.close()
      }
    })

    /** Every optional constructor dependency of a class a host references by name must be exported by the module, or Nest resolves it to `undefined` there without a word. */
    it.each([[BudgetGuard], [MeteringInterceptor]])(
      'exports every optional dependency of %p',
      (enhancer) => {
        const optional = Reflect.getMetadata(OPTIONAL_DEPS_METADATA, enhancer) as number[]
        const declared = Reflect.getMetadata(SELF_DECLARED_DEPS_METADATA, enhancer) as {
          index: number
          param: unknown
        }[]
        const exported = libraryModule(entry, [], makeFullStore()).exports ?? []
        const tokens = optional.map(
          (index) => declared.find((dependency) => dependency.index === index)?.param
        )
        expect(tokens.length).toBeGreaterThan(0)
        for (const token of tokens) expect(exported).toContain(token)
      }
    )
  }
)
