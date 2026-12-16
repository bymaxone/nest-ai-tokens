/**
 * @fileoverview The tables `validateOptions` reads: the store methods each port requires, the options that must be functions,
 * groups, switches or non-null. Stryker does not mutate an `as const` table, so each entry is pinned by the refusal it causes.
 * @layer server
 */

import { makeFullStore } from '../../../test/fakes/full-store'
import { AiTokensException } from '../errors'
import { validateOptions } from './validate-options'

/** The `details.reason` the typed refusal of `options` carries. */
function reasonOf(options: Record<string, unknown>): string {
  try {
    validateOptions(options as never)
  } catch (error) {
    if (!(error instanceof AiTokensException)) throw error
    return (error.getResponse() as { error: { details: { reason: string } } }).error.details.reason
  }
  throw new Error('accepted')
}

/** A full store with one method removed. */
function storeWithout(method: string): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries({ ...makeFullStore() }).filter(([name]) => name !== method)
  )
}

const LEDGER = [
  'append',
  'transition',
  'findByIdempotencyKey',
  'findById',
  'findExpiredHolds',
  'query',
  'sumCost',
  'lastHash',
  'findEffectsOwed',
  'findEffectsOwedFor',
  'clearEffectsOwed'
]
const PRICING = [
  'resolveRate',
  'nextPriceFrom',
  'upsertPriceVersion',
  'getPriceHistory',
  'listModels'
]
const WALLET = [
  'getWallet',
  'appendEntry',
  'conditionalDebit',
  'openGrants',
  'listEntries',
  'reconcile'
]
const BUDGET = [
  'upsert',
  'remove',
  'findBudgetById',
  'findMatching',
  'conditionalConsume',
  'adjustWindow',
  'consumeWindowOnce',
  'adjustWindowOnce',
  'commitReference',
  'dropReference',
  'getWindow',
  'setWindowStart'
]
const GROUPS = [
  'pricing',
  'wallets',
  'budgets',
  'holds',
  'settlement',
  'ledger',
  'events',
  'telemetry',
  'reporting',
  'content'
]
const SWITCHES = [
  ['pricing', 'seedFromSnapshot'],
  ['pricing', 'strict'],
  ['budgets', 'failClosed'],
  ['settlement', 'enabled'],
  ['events', 'emitter'],
  ['telemetry', 'metrics']
]

describe('the store ports validateOptions requires', () => {
  it.each(LEDGER)('requires the ledger method %s', (method) => {
    // Scenario: a store without this ledger method is refused and the method is named.
    expect(reasonOf({ store: storeWithout(method) })).toBe(
      `store is missing the required ledger method "${method}"`
    )
  })

  it.each(PRICING)('requires the pricing method %s', (method) => {
    // Scenario: a store without this pricing method is refused and the method is named.
    expect(reasonOf({ store: storeWithout(method) })).toBe(
      `store is missing the required pricing method "${method}"`
    )
  })

  it.each(WALLET)('requires the wallet method %s when wallets are on', (method) => {
    // Scenario: wallets on, store without this wallet method: refused with the method named.
    expect(reasonOf({ store: storeWithout(method), wallets: {} })).toBe(
      `wallets enabled but store is missing "${method}"`
    )
  })

  it.each(BUDGET)('requires the budget method %s when budgets are on', (method) => {
    // Scenario: budgets on, store without this budget method: refused with the method named.
    expect(reasonOf({ store: storeWithout(method), budgets: {} })).toBe(
      `budgets enabled but store is missing "${method}"`
    )
  })

  it('asks for no method beyond the four lists', () => {
    // Scenario: a store with exactly the listed methods is accepted, so no table holds a name this suite does not know.
    const store = Object.fromEntries(
      [...LEDGER, ...PRICING, ...WALLET, ...BUDGET].map((name) => [name, () => undefined])
    )
    expect(() => {
      validateOptions({ store, wallets: {}, budgets: {} } as never)
    }).not.toThrow()
  })
})

describe('the option kinds validateOptions requires', () => {
  it.each(['scopeResolver', 'fx'])('refuses %s when it is not a function', (name) => {
    // Scenario: a string where a function is read.
    expect(reasonOf({ store: makeFullStore(), [name]: 'x' })).toBe(`${name} must be a function`)
  })

  it.each(GROUPS)('refuses %s when it is not an object', (name) => {
    // Scenario: a string where a group of options is read.
    expect(reasonOf({ store: makeFullStore(), [name]: 'x' })).toBe(`${name} must be an object`)
  })

  it.each(SWITCHES)('refuses %s.%s when it is not a boolean', (group, name) => {
    // Scenario: the string 'false' would read as truthy and switch the option on.
    expect(reasonOf({ store: makeFullStore(), [group]: { [name]: 'false' } })).toBe(
      `${group}.${name} must be true or false`
    )
  })

  it.each(['budgets', 'wallets', 'ledger'])('refuses a null %s', (group) => {
    // Scenario: a group that failed to load as null must not read as left out.
    expect(reasonOf({ store: makeFullStore(), [group]: null })).toBe(
      `${group} must be an object, or left out`
    )
  })
})
