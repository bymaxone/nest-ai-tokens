/**
 * @fileoverview An identifier with a lone surrogate is refused where it enters, naming the argument. UTF-8 writes a lone surrogate
 * as U+FFFD, so two ids that differ only there would reach the same hash, lock, Redis key or unique column. U+FFFD itself, and a
 * valid pair, stay accepted and distinct.
 * @layer server
 */

import { callOf, reasonOf, setAt } from '../test/fakes/argument-values-fixtures'
import { FILTER, build } from '../test/fakes/usage-report-fixtures'

const HIGH = 'a\ud800b'
const LOW = 'a\udc00b'
const REPLACEMENT = 'a�b'
const PAIR = 'a😀b'

const WELL_FORMED = (name: string): string => `${name} must be well-formed UTF-16`

type Row = readonly [call: string, path: (string | number)[], name: string]

/** One call per kind of caller that passes an id: tenant, scope, owner, budget, text, read filter. */
const ID_ROWS: Row[] = [
  ['ledger.verifyChain', [0], 'tenantId'],
  ['ledger.findById', [0], 'id'],
  ['ledger.findByIdempotencyKey', [1], 'idempotencyKey'],
  ['metering.getStatus', [1, 'id'], 'scope.id'],
  ['metering.hold', [0, 'feature'], 'context.feature'],
  ['wallets.getBalance', [0, 'ownerId'], 'wallet.ownerId'],
  ['budgets.list', [0], 'tenantId'],
  ['budgets.removeBudget', [0], 'budgetId'],
  ['pricing.getPriceHistory', [1], 'model'],
  ['reports.summarize', [0, 'tenantId'], 'tenantId'],
  ['budgets.upsertBudget', [0, 'id'], 'id'],
  ['budgets.upsertBudget', [0, 'tenantId'], 'tenantId'],
  ['budgets.upsertBudget', [0, 'scope', 'id'], 'scope.id'],
  ['metering.record', [0, 'context', 'idempotencyKey'], 'context.idempotencyKey'],
  ['metering.record', [0, 'context', 'tenantId'], 'context.tenantId'],
  ['metering.record', [0, 'context', 'scope', 'id'], 'context.scope.id'],
  ['metering.record', [0, 'context', 'beneficiary'], 'context.beneficiary'],
  ['metering.record', [0, 'context', 'requestedBy'], 'context.requestedBy'],
  ['metering.record', [0, 'context', 'correlationId'], 'context.correlationId'],
  ['wallets.grant', [0, 'tenantId'], 'wallet.tenantId'],
  ['wallets.grant', [1, 'idempotencyKey'], 'idempotencyKey'],
  ['pricing.upsertPrice', [0, 'model'], 'model'],
  ['pricing.upsertPrice', [0, 'provider'], 'provider'],
  ['ledger.query', [0, 'scope'], 'filter.scope'],
  ['ledger.query', [0, 'beneficiary'], 'filter.beneficiary'],
  ['ledger.sumCost', [0, 'scope'], 'filter.scope'],
  ['reports.summarize', [0, 'scope'], 'filter.scope'],
  ['reports.summarize', [0, 'beneficiary'], 'filter.beneficiary'],
  ['wallets.debit', [1, 'idempotencyKey'], 'idempotencyKey'],
  ['wallets.debit', [1, 'reason'], 'reason'],
  ['wallets.debit', [1, 'usageRecordId'], 'usageRecordId'],
  ['wallets.refund', [1, 'idempotencyKey'], 'idempotencyKey'],
  ['wallets.refund', [1, 'usageRecordId'], 'usageRecordId'],
  ['wallets.refund', [1, 'debitEntryId'], 'debitEntryId'],
  ['wallets.adjust', [1, 'idempotencyKey'], 'idempotencyKey'],
  ['wallets.adjust', [1, 'reason'], 'reason'],
  ['wallets.settleAdjustment', [1, 'idempotencyKey'], 'idempotencyKey'],
  ['wallets.settleAdjustment', [1, 'usageRecordId'], 'usageRecordId'],
  ['wallets.settleAdjustment', [1, 'reason'], 'reason'],
  ['wallets.reconcile', [0, 'ownerId'], 'wallet.ownerId'],
  ['wallets.getEntries', [0, 'tenantId'], 'wallet.tenantId'],
  ['budgets.rotateWindow', [0], 'budgetId'],
  ['budgets.rotateWindow', [1], 'tenantId'],
  ['budgets.reconcileWindow', [0], 'budgetId'],
  ['budgets.status', [0], 'tenantId'],
  ['budgets.status', [1, 'id'], 'scope.id'],
  ['metering.reverse', [0], 'usageRecordId'],
  ['metering.reverse', [1], 'reason'],
  ['metering.release', [0, 'id'], 'hold.id'],
  ['metering.release', [2], 'reason'],
  ['metering.capture', [0, 'id'], 'hold.id'],
  ['metering.estimateCost', [0, 'model'], 'model'],
  ['pricing.resolveRate', [0, 'model'], 'model']
]

/** The value to plant: a scope filter takes an object, every other row takes the text. */
function planted(name: string, text: string): unknown {
  return isScopeName(name) ? { type: 'user', id: text } : text
}

/** Whether the row plants a scope object, whose id is the text. */
function isScopeName(name: string): boolean {
  return name.startsWith('filter.') || name === 'context.beneficiary'
}

describe('an identifier with a lone surrogate', () => {
  it.each(ID_ROWS.flatMap((row) => [[...row, HIGH] as const, [...row, LOW] as const]))(
    'is refused by %s at %j (%s)',
    async (call, path, name, text) => {
      const { run, args } = await callOf(call)
      setAt(args, path, planted(name, text))
      const argument = isScopeName(name) ? `${name}.id` : name
      expect(await reasonOf(() => run(args))).toBe(
        `AI_TOKENS_INVALID_CONFIG ${WELL_FORMED(argument)}`
      )
    }
  )

  it.each([
    ['U+FFFD', REPLACEMENT],
    ['a valid pair', PAIR]
  ])('is not one when it holds %s: the tenant of a read is accepted', async (_label, text) => {
    const { run, args } = await callOf('ledger.verifyChain')
    setAt(args, [0], text)
    expect(await reasonOf(() => run(args))).toBeUndefined()
  })

  it('refuses a lone surrogate in an entry of a list of features and tags, naming the entry', async () => {
    for (const [call, field] of [
      ['ledger.query', 'features'],
      ['ledger.query', 'tags']
    ] as const) {
      const { run, args } = await callOf(call)
      setAt(args, [0, field], ['ok', HIGH])
      expect(await reasonOf(() => run(args))).toBe(
        `AI_TOKENS_INVALID_CONFIG ${WELL_FORMED(`filter.${field}[1]`)}`
      )
    }
  })

  it.each(['feature', 'model', 'systemCostCategory'])(
    'refuses a lone surrogate in the read filter text %s, naming it',
    async (field) => {
      for (const call of ['ledger.query', 'ledger.sumCost', 'reports.summarize']) {
        const { run, args } = await callOf(call)
        setAt(args, [0, field], LOW)
        expect(await reasonOf(() => run(args))).toBe(
          `AI_TOKENS_INVALID_CONFIG ${WELL_FORMED(`filter.${field}`)}`
        )
      }
    }
  )

  it.each([
    ['tenantId', 'tenantId'],
    ['scope', 'filter.scope.id'],
    ['beneficiary', 'filter.beneficiary.id']
  ])('is refused by the report export in %s', async (field, argument) => {
    const { service } = build()
    const text = field === 'tenantId' ? HIGH : { type: 'user', id: LOW }
    const given = { ...FILTER, [field]: text }
    expect(await reasonOf(() => service.export(given, 'json'))).toBe(
      `AI_TOKENS_INVALID_CONFIG ${WELL_FORMED(argument)}`
    )
  })
})
