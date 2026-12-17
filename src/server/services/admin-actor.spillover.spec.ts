/**
 * @fileoverview Where the actor of an admin call must not appear: an omitted actor reaches the audit hook as no actor from export,
 * verifyChain and upsertPrice, and across all ten admin methods a given actor shows up in the audit hook and in no log line, no
 * telemetry measurement and no other event hook.
 * @layer server
 */

import { Logger } from '@nestjs/common'
import { BudgetService } from './budget.service'
import { LedgerService } from './ledger.service'
import { PricingService } from './pricing.service'
import { UsageReportService } from './usage-report.service'
import { WalletService } from './wallet.service'
import type { ResolvedAiTokensOptions } from '../config'
import type { ITelemetrySink } from '../interfaces'
import { InMemoryBudgetStore } from '../../../test/fakes/in-memory-budget-store'
import { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import { InMemoryPricingStore } from '../../../test/fakes/in-memory-pricing-store'
import { InMemoryWalletStore } from '../../../test/fakes/in-memory-wallet-store'
import { NOW, TENANT, budgetInput } from '../../../test/fakes/budget-fixtures'
import { appendInput, collect, FILTER } from '../../../test/fakes/usage-report-fixtures'
import { build, seedGpt5 } from '../../../test/fakes/metering-harness'
import { context, normalized } from '../../../test/fakes/metering-data'
import { OPTIONS, REF } from '../../../test/fakes/wallet-service-fixtures'

const ACTOR = 'operator-7f3a91@example.invalid'
const GRANT = { amountNanoUsd: 100n, idempotencyKey: 'g1', reason: 'seed' }
const REPORTING = { currency: 'USD', fx: undefined, reporting: { maxExportRows: 10 } } as const
const LEVELS = ['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const

/** Everything a call may say outside the audit hook, and what the audit hook heard. */
interface Captured {
  /** Arguments of every logger call. */
  elsewhere: unknown[]
  /** The audit hook's calls: the action, the details and the extra arguments it was given. */
  audits: { action: string; details: unknown; rest: unknown[] }[]
}

/** A bigint-safe text of everything captured, to search for the actor in. */
function textOf(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'bigint' ? item.toString() : item
  )
}

/** One admin method, run with `actor` (or none), and the capture it wrote to. */
type Runner = (actor: string | undefined, sink: Captured) => Promise<void>

/** The wallet calls: grant, adjust and reconcile, each with the actor. */
async function wallet(
  call: 'grant' | 'adjust' | 'reconcile',
  actor: string | undefined,
  sink: Captured
): Promise<void> {
  const hooks = {
    granted: (...args: unknown[]): void => void sink.elsewhere.push(args),
    depleted: (...args: unknown[]): void => void sink.elsewhere.push(args),
    insufficient: (...args: unknown[]): void => void sink.elsewhere.push(args),
    audit: (action: string, details: unknown, ...rest: unknown[]): void =>
      void sink.audits.push({ action, details, rest })
  }
  const service = new WalletService(new InMemoryWalletStore(), OPTIONS, hooks)
  const given = actor === undefined ? {} : { actor }
  if (call === 'grant') await service.grant(REF, { ...GRANT, ...given })
  else {
    await service.grant(REF, GRANT)
    sink.audits.length = 0
    if (call === 'adjust')
      await service.adjust(REF, {
        amountNanoUsd: 5n,
        idempotencyKey: 'a1',
        reason: 'fix',
        ...given
      })
    else await service.reconcile(REF, given)
  }
}

/** The budget calls: upsert, remove and rotate, each with the actor. */
async function budget(
  call: 'upsert' | 'remove' | 'rotate',
  actor: string | undefined,
  sink: Captured
): Promise<void> {
  const nothing = (...args: unknown[]): void => void sink.elsewhere.push(args)
  const service = new BudgetService(
    new InMemoryBudgetStore({ now: () => NOW }),
    new LedgerService(new InMemoryLedgerStore()),
    { enabled: true, defaultPolicy: 'block', alertThresholds: [0.8, 1], failClosed: true },
    () => NOW,
    {
      thresholdCrossed: nothing,
      exceeded: nothing,
      projectedExceeded: nothing,
      audit: (action, details, ...rest): void => void sink.audits.push({ action, details, rest })
    }
  )
  const given = actor === undefined ? {} : { actor }
  if (call === 'upsert') {
    await service.upsertBudget(budgetInput(given))
    return
  }
  const row = await service.upsertBudget(budgetInput())
  sink.audits.length = 0
  if (call === 'remove') await service.removeBudget(row.id, TENANT, given)
  else await service.rotateWindow(row.id, TENANT, undefined, given)
}

/** The reversal, through a metering service that has a telemetry sink and every event hook watched. */
const reverse: Runner = async (actor, sink): Promise<void> => {
  const telemetry: ITelemetrySink = {
    recordUsage: (...args): void => void sink.elsewhere.push(args),
    recordDuration: (...args): void => void sink.elsewhere.push(args)
  }
  const built = build({ telemetry })
  await seedGpt5(built.pricingStore)
  const recorded = await built.service.record({ usage: normalized(), context: context() })
  for (const [name, hook] of Object.entries(built.events))
    if (name !== 'audit') hook.mockImplementation((...args: unknown[]) => sink.elsewhere.push(args))
  built.events.audit.mockImplementation((action: string, details: unknown, ...rest: unknown[]) =>
    sink.audits.push({ action, details, rest })
  )
  await built.service.reverse(recorded.id, 'oops', actor === undefined ? {} : { actor })
}

/** The chain check. */
const verifyChain: Runner = async (actor, sink): Promise<void> => {
  const ledger = new LedgerService(
    new InMemoryLedgerStore(),
    { ledger: { hashChain: true } },
    (action, details, ...rest) => void sink.audits.push({ action, details, rest })
  )
  await ledger.verifyChain(TENANT, undefined, undefined, actor === undefined ? {} : { actor })
}

/** The export. */
const exportRows: Runner = async (actor, sink): Promise<void> => {
  const ledgerStore = new InMemoryLedgerStore()
  const service = new UsageReportService(
    ledgerStore,
    new InMemoryPricingStore(),
    REPORTING,
    (action, details, ...rest) => void sink.audits.push({ action, details, rest })
  )
  await new LedgerService(ledgerStore).append(appendInput(), 'a')
  await collect(await service.export(FILTER, 'csv', actor === undefined ? {} : { actor }))
}

/** The price change. */
const upsertPrice: Runner = async (actor, sink): Promise<void> => {
  const resolved = {
    pricing: { seedFromSnapshot: false, strict: false, cacheTtlMs: 300_000, modelAliases: {} }
  } as ResolvedAiTokensOptions
  const service = new PricingService(resolved, new InMemoryPricingStore(), () => NOW.getTime(), {
    audit: (action, details, ...rest): void => void sink.audits.push({ action, details, rest })
  })
  await service.upsertPrice(
    { provider: 'openai', model: 'gpt-5', operation: 'chat', inputNanoUsdPerMillion: 1n },
    actor === undefined ? undefined : { actor }
  )
}

/** The ten admin methods, by name. */
const METHODS: [string, Runner][] = [
  ['WalletService.grant', (actor, sink) => wallet('grant', actor, sink)],
  ['WalletService.adjust', (actor, sink) => wallet('adjust', actor, sink)],
  ['WalletService.reconcile', (actor, sink) => wallet('reconcile', actor, sink)],
  ['BudgetService.upsertBudget', (actor, sink) => budget('upsert', actor, sink)],
  ['BudgetService.removeBudget', (actor, sink) => budget('remove', actor, sink)],
  ['BudgetService.rotateWindow', (actor, sink) => budget('rotate', actor, sink)],
  ['MeteringService.reverse', reverse],
  ['UsageReportService.export', exportRows],
  ['LedgerService.verifyChain', verifyChain],
  ['PricingService.upsertPrice', upsertPrice]
]

/** Every logger call of a run goes to `into`, whatever its level. */
function watchLogger(into: unknown[]): jest.SpyInstance[] {
  return LEVELS.map((level) =>
    jest
      .spyOn(Logger.prototype, level)
      .mockImplementation((...args: unknown[]): void => void into.push(args))
  )
}

describe('an omitted actor reaches the audit hook as no actor', () => {
  /** Without an actor, export calls the hook with the action and details only. */
  it('UsageReportService.export passes no actor argument', async () => {
    const sink: Captured = { elsewhere: [], audits: [] }
    await exportRows(undefined, sink)
    expect(sink.audits.map((call) => [call.action, call.rest.length])).toEqual([
      ['ai_tokens.audit', 0]
    ])
    expect(sink.audits[0]?.details).toMatchObject({ action: 'export' })
  })

  /** Without an actor, verifyChain calls the hook with the action and details only. */
  it('LedgerService.verifyChain passes no actor argument', async () => {
    const sink: Captured = { elsewhere: [], audits: [] }
    await verifyChain(undefined, sink)
    expect(sink.audits.map((call) => [call.action, call.rest.length])).toEqual([
      ['ai_tokens.chain.verified', 0]
    ])
    expect(sink.audits[0]?.details).toMatchObject({ valid: true })
  })

  /** Without an actor, upsertPrice calls the hook with the action and details only. */
  it('PricingService.upsertPrice passes no actor argument', async () => {
    const sink: Captured = { elsewhere: [], audits: [] }
    await upsertPrice(undefined, sink)
    expect(sink.audits.map((call) => [call.action, call.rest.length])).toEqual([
      ['ai_tokens.price.upserted', 0]
    ])
    expect(sink.audits[0]?.details).toMatchObject({
      provider: 'openai',
      model: 'gpt-5',
      operation: 'chat'
    })
  })
})

describe('a given actor appears in the audit hook only', () => {
  afterEach(() => jest.restoreAllMocks())

  /** The audit hook is told the actor, and no log line, telemetry call or other hook carries it. */
  it.each(METHODS)(
    '%s keeps the actor out of every log, metric and other hook',
    async (_name, run) => {
      const sink: Captured = { elsewhere: [], audits: [] }
      watchLogger(sink.elsewhere)
      await run(ACTOR, sink)
      expect(sink.audits.map((call) => call.rest)).toEqual([[ACTOR]])
      expect(textOf(sink.elsewhere)).not.toContain(ACTOR)
    }
  )
})
