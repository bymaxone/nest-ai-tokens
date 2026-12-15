/**
 * @fileoverview The rig the metering replay specs share: a module booted over the full in-memory store with sinks that count what they
 * are asked to do, a snapshot of the budget and wallet it moves, and the helpers that read a conflict or build the append input of
 * a stored record.
 * @layer test
 */

import { Test } from '@nestjs/testing'
import { makeFullStore } from './full-store'
import type { AiTokensErrorResponse, UsageRecord, WalletRef } from '../../src/shared'
import { BymaxAiTokensModule } from '../../src/server/bymax-ai-tokens.module'
import { AiTokensException } from '../../src/server/errors'
import type {
  BymaxAiTokensModuleOptions,
  IAiTokensStore,
  MeteringContext
} from '../../src/server/interfaces'
import {
  BudgetService,
  LedgerService,
  MeteringService,
  PricingService,
  WalletService
} from '../../src/server/services/index'
import type { LedgerAppendInput } from '../../src/server/services/ledger.service'
import { initForTest } from './booted-modules'

export const SCOPE = { type: 'user' as const, id: 'u' }
export const WALLET: WalletRef = { tenantId: 't', ownerType: 'user', ownerId: 'u' }
export const RAW = { model: 'gpt-5-mini', usage: { prompt_tokens: 1000, completion_tokens: 500 } }
export const CONTEXT: MeteringContext = {
  tenantId: 't',
  scope: SCOPE,
  feature: 'f',
  idempotencyKey: 'k1',
  enforce: true
}
export const OCCURRED_AT = new Date('2026-06-01T00:00:00.000Z')
export const CONTENT = { prompt: 'p', completion: 'c' }

/** What the sinks behind the module have been asked to do. */
export interface Probe {
  events: string[]
  telemetry: number
  durations: number
  content: number
}

/** Everything a spec needs from one booted module. */
export interface Booted {
  metering: MeteringService
  ledger: LedgerService
  budgets: BudgetService
  wallets: WalletService
  pricing: PricingService
  probe: Probe
  store: IAiTokensStore
}

/** The event, telemetry and content sinks, each counting into `probe`. */
export function countingSinks(
  probe: Probe
): Pick<BymaxAiTokensModuleOptions, 'events' | 'telemetry' | 'content'> {
  return {
    events: {
      emitter: false,
      sink: {
        deliver: (event): Promise<void> => {
          probe.events.push(event.type)
          return Promise.resolve()
        }
      }
    },
    telemetry: {
      sink: {
        recordUsage: (): void => {
          probe.telemetry += 1
        },
        recordDuration: (): void => {
          probe.durations += 1
        }
      }
    },
    content: {
      store: {
        put: (): Promise<void> => {
          probe.content += 1
          return Promise.resolve()
        },
        purge: (): Promise<number> => Promise.resolve(0)
      }
    }
  }
}

/** Boot a module with wallets, budgets and counting sinks, and give the payer a wallet and a budget. */
export async function boot(
  strict = true,
  store: IAiTokensStore = makeFullStore()
): Promise<Booted> {
  const probe: Probe = { events: [], telemetry: 0, durations: 0, content: 0 }
  const options: BymaxAiTokensModuleOptions = {
    store,
    wallets: {},
    budgets: {},
    scopeResolver: () => ({ tenantId: 't', scope: SCOPE, feature: 'f' }),
    pricing: { strict },
    ...countingSinks(probe)
  }
  const moduleRef = await Test.createTestingModule({
    imports: [BymaxAiTokensModule.forRoot(options)]
  }).compile()
  await initForTest(moduleRef)
  const booted: Booted = {
    metering: moduleRef.get(MeteringService),
    ledger: moduleRef.get(LedgerService),
    budgets: moduleRef.get(BudgetService),
    wallets: moduleRef.get(WalletService),
    pricing: moduleRef.get(PricingService),
    probe,
    store
  }
  await booted.wallets.grant(WALLET, {
    amountNanoUsd: 50_000_000n,
    idempotencyKey: 'grant',
    reason: 'seed'
  })
  await booted.budgets.upsertBudget({
    tenantId: 't',
    scope: SCOPE,
    limitNanoUsd: 100_000_000n,
    window: 'total'
  })
  return booted
}

/** Everything a replay must leave exactly as the first call left it. */
export async function snapshot(booted: Booted): Promise<Record<string, unknown>> {
  const [status] = await booted.budgets.status('t', SCOPE)
  const balance = await booted.wallets.getBalance(WALLET)
  return {
    spent: status?.spent,
    balance: balance.nanoUsd,
    rows: (await booted.ledger.query({ tenantId: 't' })).length,
    events: [...booted.probe.events],
    telemetry: booted.probe.telemetry,
    content: booted.probe.content
  }
}

/** The idempotency-conflict code behind a rejected call. */
export function conflictCode(error: unknown): string | undefined {
  return error instanceof AiTokensException
    ? (error.getResponse() as AiTokensErrorResponse).error.code
    : undefined
}

/** Fields a store assigns or a later transition changes; the rest is what a caller appends. */
export const STORE_FIELDS = new Set([
  'id',
  'hash',
  'prevHash',
  'createdAt',
  'updatedAt',
  'idempotencyKey',
  'totalTokens',
  'reversedByRecordId'
])

/** The append input of a record, so a spec can store the row another version would have written. */
export function appendInputOf(
  record: UsageRecord,
  over: Partial<LedgerAppendInput> = {}
): LedgerAppendInput {
  const fields = Object.fromEntries(
    Object.entries(record).filter(([key]) => !STORE_FIELDS.has(key))
  )
  return { ...fields, ...over } as LedgerAppendInput
}
