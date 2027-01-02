/**
 * @fileoverview The harness of the budget action specs: both modules booted over a store that records its writes and window reads, the
 * input a save takes, and the readers of a refusal and of the audit events.
 * @layer test
 */

import { Test } from '@nestjs/testing'
import { BymaxAiTokensModule } from '@bymax-one/nest-ai-tokens'
import type { AiTokensEvent, IAiTokensStore, AiTokensException } from '@bymax-one/nest-ai-tokens'
import { BymaxAiTokensAdminModule } from '../../src/admin/admin.module'
import { AiTokensAdminActionsService } from '../../src/admin/actions/admin-actions.service'
import { makeFullStore } from './full-store'

type Compiled = Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>>

const booted: Compiled[] = []

afterEach(async () => {
  await Promise.all(booted.splice(0).map((moduleRef) => moduleRef.close()))
})

/** The code a typed refusal carries, and the argument it names. */
export function refusal(error: unknown): { code: string; argument: unknown } {
  const body = (error as AiTokensException).getResponse() as {
    error: { code: string; details?: { argument?: unknown } }
  }
  return { code: body.error.code, argument: body.error.details?.argument }
}

/** What a rejected promise threw. */
export async function refused(work: Promise<unknown>): Promise<unknown> {
  try {
    await work
  } catch (error) {
    return error
  }
  throw new Error('expected a refusal')
}

/** Both modules booted over a recording store: the actions, the store, what it wrote and read, and the events the sink saw. */
export interface Harness {
  readonly actions: AiTokensAdminActionsService
  readonly store: IAiTokensStore
  readonly writes: string[]
  readonly reads: string[]
  readonly audits: AiTokensEvent[]
  /** The types of the events the sink rejected. */
  readonly rejected: string[]
  readonly logged: Record<string, unknown>[]
  /** Members of the store replaced once the module has booted. */
  readonly later: Record<string, unknown>
}

/** The store methods that write a budget. */
const WRITERS = new Set([
  'upsert',
  'remove',
  'setWindowStart',
  'replaceManaged',
  'removeManaged',
  'rotate'
])

/** The full store behind a proxy that records its writes and window reads, with `tweak` and `later` replacing members of it. */
export function recordingStore(
  tweak: Record<string, unknown>,
  later: Record<string, unknown>,
  writes: string[],
  reads: string[],
  managed = false
): IAiTokensStore {
  return new Proxy(makeFullStore(false, managed), {
    get(target, name, receiver): unknown {
      if (typeof name === 'string' && name in later) return later[name]
      if (typeof name === 'string' && name in tweak) return tweak[name]
      const member: unknown = Reflect.get(target, name, receiver)
      if (typeof member !== 'function') return member
      return (...args: unknown[]): unknown => {
        if (typeof name === 'string' && WRITERS.has(name)) writes.push(name)
        if (name === 'getWindow') reads.push('getWindow')
        return Reflect.apply(member, target, args)
      }
    },
    has: (target, name) =>
      typeof name === 'string' && name in tweak ? tweak[name] !== undefined : name in target
  })
}

/** What a harness boots with. */
interface BootOptions {
  budgets?: boolean
  timeoutMs?: number
  throwing?: boolean
  wallets?: bigint
  /** The store has the methods that check a manager. */
  managed?: boolean
}

/** Both modules over a store that records its writes and window reads, with `tweak` replacing members of it. */
export async function boot(
  tweak: Record<string, unknown> = {},
  options: BootOptions = {}
): Promise<Harness> {
  const later: Record<string, unknown> = {}
  const writes: string[] = []
  const reads: string[] = []
  const store = recordingStore(tweak, later, writes, reads, options.managed === true)
  const audits: AiTokensEvent[] = []
  const rejected: string[] = []
  const sink = {
    deliver: (event: AiTokensEvent): Promise<void> => {
      if (event.type === 'ai_tokens.audit') audits.push(event)
      if (options.throwing !== true) return Promise.resolve()
      rejected.push(event.type)
      return Promise.reject(new Error('sink down'))
    }
  }
  const moduleRef = await Test.createTestingModule({
    imports: [
      BymaxAiTokensModule.forRoot({
        store,
        scopeResolver: (): never => {
          throw new Error('unused')
        },
        ...(options.budgets === false ? {} : { budgets: {} }),
        ...(options.wallets === undefined
          ? {}
          : { wallets: { creditRateNanoUsd: options.wallets } }),
        events: { sink }
      }),
      BymaxAiTokensAdminModule.forRoot(
        options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }
      )
    ]
  }).compile()
  booted.push(moduleRef)
  await moduleRef.init()
  const actions = moduleRef.get(AiTokensAdminActionsService)
  const logged: Record<string, unknown>[] = []
  const context = Reflect.get(actions, 'budget') as { logger: object }
  Reflect.set(context, 'logger', {
    warn: (line: Record<string, unknown>): void => {
      logged.push(line)
    }
  })
  writes.length = 0
  return { actions, store, writes, reads, audits, rejected, logged, later }
}

/** A save's parameters, with `over` replacing members and `undefined` removing one. */
export function save(over: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    tenantId: 't1',
    scope: { type: 'user', id: 'u1' },
    limit: { amount: { nanoUsd: '10000000000' } },
    window: 'day',
    actor: 'op-1',
    ...over
  }
  return Object.fromEntries(Object.entries(base).filter(([, value]) => value !== undefined))
}

/** The actions an audit event names. */
export function named(audits: AiTokensEvent[]): string[] {
  return audits.map((event) => (event.data as { action: string }).action)
}
