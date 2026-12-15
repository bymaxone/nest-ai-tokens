/**
 * @fileoverview Every public method of the ledger, wallet and budget services that takes an id which reaches a hash, a lock, a primary
 * key or a unique column refuses a lone surrogate before its store is touched. UTF-8 writes a lone surrogate as U+FFFD, so `k\ud800`
 * and `k�` would be one key in the database. The inventory test fails for a public method that is neither probed here nor named, with
 * its reason, in the table of methods that take no such id, so a new method cannot be added without answering the question.
 * @layer server
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import { InMemoryWalletStore } from '../../../test/fakes/in-memory-wallet-store'
import { reasonOf } from '../../../test/fakes/argument-values-fixtures'
import {
  TENANT,
  USER_SCOPE,
  context,
  makeService,
  usageRecord
} from '../../../test/fakes/budget-fixtures'
import { OPTIONS } from '../../../test/fakes/wallet-service-fixtures'
import { BudgetService } from './budget.service'
import { ContentCapture } from './content-capture'
import { LedgerService, type LedgerAppendInput } from './ledger.service'
import { MarkupResolver } from './markup.resolver'
import { MeteringService } from './metering.service'
import { PricingService } from './pricing.service'
import { UsageReportService } from './usage-report.service'
import { WalletService } from './wallet.service'

const HIGH = 'k\ud800'
const LOW = 'k\udc00'
const REPLACEMENT = 'k�'

const WELL_FORMED = (name: string): string =>
  `AI_TOKENS_INVALID_CONFIG ${name} must be well-formed UTF-16`

/** The services over in-memory stores, and every method of those stores, counted. */
interface World {
  readonly ledger: LedgerService
  readonly wallets: WalletService
  readonly budgets: BudgetService
  readonly ledgerStore: InMemoryLedgerStore
  readonly reached: () => number
}

/** A ledger input without the fields the service adds. */
function appendInput(over: Partial<LedgerAppendInput> = {}): LedgerAppendInput {
  const record: Record<string, unknown> = { ...usageRecord(over) }
  delete record.idempotencyKey
  delete record.totalTokens
  return record as unknown as LedgerAppendInput
}

/** Count every call of every method of `store`, which is how a test sees that a refusal came before the store. */
function counted(store: object, calls: { count: number }): void {
  for (
    let proto: object | null = Object.getPrototypeOf(store) as object;
    proto !== null && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto) as object | null
  ) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      const method = (store as Record<string, unknown>)[name]
      if (name === 'constructor' || typeof method !== 'function') continue
      const original = method as (...args: unknown[]) => unknown
      Object.defineProperty(store, name, {
        configurable: true,
        value: (...args: unknown[]): unknown => {
          calls.count += 1
          return original.apply(store, args)
        }
      })
    }
  }
}

function world(): World {
  const calls = { count: 0 }
  const { service: budgets, store: budgetStore, ledgerStore } = makeService()
  const walletStore = new InMemoryWalletStore({ burnOrder: 'expiry' })
  const ledger = new LedgerService(ledgerStore)
  const wallets = new WalletService(walletStore, OPTIONS)
  for (const store of [budgetStore, walletStore, ledgerStore]) counted(store, calls)
  return { ledger, wallets, budgets, ledgerStore, reached: () => calls.count }
}

/** One probe: the method called with `text` in the one place it names, everything else well formed. */
interface Probe {
  readonly method: string
  readonly argument: string
  readonly run: (w: World, text: string) => Promise<unknown>
}

const DELTA = { nanoUsd: 5n, tokens: 1, count: 1 }
const AT = new Date('2026-06-15T00:00:00.000Z')

/** Every id of an unregistered public method that feeds a hash, a lock, a key or a lookup of a row. */
const PROBES: Probe[] = [
  {
    method: 'ledger.append',
    argument: 'tenantId',
    run: (w, t) => w.ledger.append(appendInput({ tenantId: t }))
  },
  {
    method: 'ledger.append',
    argument: 'idempotencyKey',
    run: (w, t) => w.ledger.append(appendInput(), t)
  },
  {
    method: 'ledger.append',
    argument: 'reversesRecordId',
    run: (w, t) => w.ledger.append(appendInput({ reversesRecordId: t }))
  },
  {
    method: 'ledger.findExpiredHolds',
    argument: 'excludeIds[1]',
    run: (w, t) => w.ledger.findExpiredHolds(AT, 5, ['ok', t])
  },
  {
    method: 'ledger.transition',
    argument: 'id',
    run: (w, t) => w.ledger.transition(t, 'posted', 'reversed')
  },
  {
    method: 'ledger.transition',
    argument: 'reversedByRecordId',
    run: (w, t) => w.ledger.transition('x', 'posted', 'reversed', { reversedByRecordId: t })
  },
  {
    method: 'ledger.findEffectsOwedFor',
    argument: 'id',
    run: (w, t) => w.ledger.findEffectsOwedFor(t)
  },
  {
    method: 'ledger.clearEffectsOwed',
    argument: 'id',
    run: (w, t) => w.ledger.clearEffectsOwed(t)
  },
  { method: 'ledger.reverse', argument: 'recordId', run: (w, t) => w.ledger.reverse(t, 'why') },
  {
    method: 'budgets.consume',
    argument: 'key',
    run: (w, t) => w.budgets.consume(context(), DELTA, AT, t, 'a1')
  },
  {
    method: 'budgets.consume',
    argument: 'attempt',
    run: (w, t) => w.budgets.consume(context(), DELTA, AT, 'k1', t)
  },
  {
    method: 'budgets.release',
    argument: 'key',
    run: (w, t) => w.budgets.release(context(), DELTA, AT, t, 'a1')
  },
  {
    method: 'budgets.release',
    argument: 'attempt',
    run: (w, t) => w.budgets.release(context(), DELTA, AT, 'k1', t)
  },
  {
    method: 'budgets.commit',
    argument: 'key',
    run: (w, t) => w.budgets.commit(context(), DELTA, AT, t, 'a1')
  },
  {
    method: 'budgets.commit',
    argument: 'attempt',
    run: (w, t) => w.budgets.commit(context(), DELTA, AT, 'k1', t)
  },
  {
    method: 'budgets.adjust',
    argument: 'key',
    run: (w, t) => w.budgets.adjust(context(), DELTA, AT, t)
  },
  {
    method: 'budgets.list',
    argument: 'scope.id',
    run: (w, t) => w.budgets.list(TENANT, { type: 'user', id: t })
  },
  {
    method: 'wallets.getBalanceBreakdown',
    argument: 'wallet.ownerId',
    run: (w, t) =>
      w.wallets.getBalanceBreakdown({ tenantId: TENANT, ownerType: 'user', ownerId: t })
  },
  ...(['idempotencyKey', 'usageRecordId', 'reason'] as const).map((field) => ({
    method: 'wallets.settleAdjustment',
    argument: field,
    run: (w: World, t: string) =>
      w.wallets.settleAdjustment(
        { tenantId: TENANT, ownerType: 'user', ownerId: 'u1' },
        { amountNanoUsd: 5n, idempotencyKey: 'sk', usageRecordId: 'ur', reason: 'r', [field]: t }
      )
  }))
]

describe('a lone surrogate in an id of an unregistered service method', () => {
  it.each(PROBES.flatMap((probe) => [[probe, HIGH] as const, [probe, LOW] as const]))(
    'is refused by $0.method in $0.argument before the store is reached',
    async (probe, text) => {
      const w = world()
      expect(await reasonOf(() => probe.run(w, text))).toBe(WELL_FORMED(probe.argument))
      expect(w.reached()).toBe(0)
    }
  )

  it.each(PROBES)('does not refuse U+FFFD in $method $argument', async (probe) => {
    const w = world()
    expect(await reasonOf(() => probe.run(w, REPLACEMENT))).not.toBe(WELL_FORMED(probe.argument))
  })
})

describe('the input of ledger.append', () => {
  it('is refused with the name of the argument when it is not an object', async () => {
    const { ledger, reached } = world()
    expect(await reasonOf(() => ledger.append(null as unknown as LedgerAppendInput))).toBe(
      'AI_TOKENS_INVALID_CONFIG input must be an object'
    )
    expect(reached()).toBe(0)
  })
})

describe('the reason of wallets.settleAdjustment', () => {
  it('is required, and refused as text when it is missing', async () => {
    const w = world()
    const run = (): Promise<unknown> =>
      w.wallets.settleAdjustment(
        { tenantId: TENANT, ownerType: 'user', ownerId: 'u1' },
        { amountNanoUsd: 5n, idempotencyKey: 'sk', reason: undefined as unknown as string }
      )
    expect(await reasonOf(run)).toMatch(/reason/)
    expect(w.reached()).toBe(0)
  })
})

describe('two ids that differ only in a lone surrogate', () => {
  it('are never one ledger row: the key with the lone surrogate is refused, the key with U+FFFD is stored once', async () => {
    const { ledger, ledgerStore } = world()
    await ledger.append(appendInput(), REPLACEMENT)
    expect(await reasonOf(() => ledger.append(appendInput(), HIGH))).toBe(
      WELL_FORMED('idempotencyKey')
    )
    expect(await ledgerStore.query({ tenantId: TENANT })).toHaveLength(1)
  })

  it('are never one budget application: the movement of k\\ud800 is refused and that of k� is applied once', async () => {
    const { service, store } = makeService()
    await service.upsertBudget({
      tenantId: TENANT,
      scope: USER_SCOPE,
      window: 'day',
      limitCount: 10
    })
    await service.consume(context(), DELTA, AT, REPLACEMENT, 'a1')
    expect(await reasonOf(() => service.consume(context(), DELTA, AT, HIGH, 'a1'))).toBe(
      WELL_FORMED('key')
    )
    const [budget] = await service.list(TENANT, USER_SCOPE)
    const spend = await store.getWindow(budget?.id ?? '', AT)
    expect(spend?.spentCount).toBe(1)
  })
})

/** The public methods of a service class, by name: the names on its prototype that its source does not declare `private`. */
function publicMethods(source: string, prototype: object): string[] {
  const text = readFileSync(join(__dirname, source), 'utf8')
  const hidden = new Set(
    [...text.matchAll(/^ {2}(?:private|protected) (?:async |get |set )?\*?(\w+)/gm)].map(
      (m) => m[1]
    )
  )
  return Object.getOwnPropertyNames(prototype).filter(
    (name) => name !== 'constructor' && !hidden.has(name)
  )
}

/** Where the id of each public method is refused, or why the method takes none that reaches a hash, a lock, a key or a lookup of a row. */
const INVENTORY: { source: string; type: { prototype: object }; named: Record<string, string> }[] =
  [
    {
      source: 'ledger.service.ts',
      type: LedgerService,
      named: {
        append: 'probed here: tenantId, idempotencyKey (ctxKey), reversesRecordId',
        findByIdempotencyKey: 'well-formed-ids.spec.ts: tenantId, idempotencyKey',
        findById: 'well-formed-ids.spec.ts: id',
        findExpiredHolds: 'probed here: excludeIds',
        query: 'well-formed-ids.spec.ts: the read filter',
        sumCost: 'well-formed-ids.spec.ts: the read filter',
        transition: 'probed here: id, reversedByRecordId',
        findEffectsOwed: 'no id: a date and a count',
        findEffectsOwedFor: 'probed here: id',
        clearEffectsOwed: 'probed here: id',
        verifyChain: 'well-formed-ids.spec.ts: tenantId',
        reverse: 'probed here: recordId; the reason is not stored'
      }
    },
    {
      source: 'wallet.service.ts',
      type: WalletService,
      named: {
        getBalance: 'well-formed-ids.spec.ts: wallet.tenantId, ownerId',
        getBalanceBreakdown: 'probed here: wallet.ownerId',
        grant: 'well-formed-ids.spec.ts: wallet, idempotencyKey, reason, usageRecordId',
        debit: 'well-formed-ids.spec.ts: idempotencyKey, reason, usageRecordId',
        refund: 'well-formed-ids.spec.ts: idempotencyKey, usageRecordId, debitEntryId',
        adjust: 'well-formed-ids.spec.ts: idempotencyKey, reason',
        settleAdjustment: 'probed here: idempotencyKey, usageRecordId, reason',
        getEntries: 'well-formed-ids.spec.ts: wallet',
        reconcile: 'well-formed-ids.spec.ts: wallet'
      }
    },
    {
      source: 'budget.service.ts',
      type: BudgetService,
      named: {
        upsertBudget: 'well-formed-ids.spec.ts: id, tenantId, scope.id',
        removeBudget: 'well-formed-ids.spec.ts: budgetId, tenantId',
        list: 'well-formed-ids.spec.ts: tenantId; probed here: scope.id',
        rotateWindow: 'well-formed-ids.spec.ts: budgetId, tenantId',
        consume: 'probed here: key, attempt; the context is read by the tenant lookup',
        release: 'probed here: key, attempt',
        commit: 'probed here: key, attempt',
        adjust: 'probed here: key',
        reconcileWindow: 'well-formed-ids.spec.ts: budgetId, tenantId',
        status: 'well-formed-ids.spec.ts: tenantId, scope.id'
      }
    },
    {
      source: 'metering.service.ts',
      type: MeteringService,
      named: {
        record:
          'well-formed-ids.spec.ts: context tenantId, scope, beneficiary, feature, idempotencyKey, requestedBy, correlationId',
        estimateCost: 'well-formed-ids.spec.ts: provider, model, operation, serviceTier',
        hold: 'well-formed-ids.spec.ts: context, estimate',
        capture:
          'well-formed-ids.spec.ts: hold.id; the caller is compared with the stored hold, and a mismatch answers HOLD_NOT_FOUND',
        reportSettleFailure:
          'no key: the hold id and the caller are written to an event and a log line',
        release:
          'well-formed-ids.spec.ts: hold.id, reason; the caller is compared with the stored hold',
        meter: 'its context and estimate go through hold() and record()',
        reverse: 'well-formed-ids.spec.ts: usageRecordId, reason',
        getStatus: 'well-formed-ids.spec.ts: tenantId, scope.id',
        restoreReleasedHold:
          'internal: the record is a stored row, and its owed marker is cleared through clearEffectsOwed',
        settleOwedEffects: 'internal: the marker is a stored row'
      }
    },
    {
      source: 'pricing.service.ts',
      type: PricingService,
      named: {
        onModuleInit: 'no id',
        strict: 'no id: a flag read from the options',
        resolveRate: 'well-formed-ids.spec.ts: provider, model, operation, serviceTier',
        upsertPrice: 'well-formed-ids.spec.ts: provider, model, operation, serviceTier',
        getPriceHistory: 'well-formed-ids.spec.ts: provider, model, operation, serviceTier',
        seedFromSnapshot: 'no argument: the pinned snapshot, whose ids are well formed'
      }
    },
    {
      source: 'usage-report.service.ts',
      type: UsageReportService,
      named: {
        summarize: 'well-formed-ids.spec.ts: the read filter',
        export: 'well-formed-ids.spec.ts: the read filter'
      }
    },
    {
      source: 'markup.resolver.ts',
      type: MarkupResolver,
      named: {
        resolve:
          'its context is built from a validated record or context, and goes to the host policy only'
      }
    },
    {
      source: 'content-capture.ts',
      type: ContentCapture,
      named: {
        capture:
          'internal: the record id and the tenant are those of the row just settled; the content store is the host'
      }
    }
  ]

describe('the inventory of public methods', () => {
  it.each(INVENTORY.map((row) => [row.source, row] as const))(
    'names every public method of %s',
    (_source, row) => {
      expect(publicMethods(row.source, row.type.prototype).sort()).toEqual(
        Object.keys(row.named).sort()
      )
    }
  )
})
