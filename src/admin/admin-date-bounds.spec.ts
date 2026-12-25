/**
 * @fileoverview The dates an admin read takes: one that PostgreSQL cannot store (before year 1 or after year 9999) is refused with
 * `AI_TOKENS_INVALID_QUERY` before the store is asked, in every argument and every cursor, and the first and last storable instants pass.
 * @layer test
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { IAiTokensStore } from '@bymax-one/nest-ai-tokens'
import { makeFullStore } from '../../test/fakes/full-store'
import { resolveAdminOptions } from './admin-options'
import { listPrices } from './admin-price-reads'
import { priceAfter } from './admin-price-views'
import { budgetAfter } from './admin-budget-views'
import type { AdminReadContext } from './admin-reads-common'
import { range, window } from './admin-validation'
import { entryAfter } from './admin-wallet-views'
import { listWalletEntries } from './admin-wallet-reads'

const BELOW = new Date('0000-12-31T23:59:59.999Z')
const ABOVE = new Date('+010000-01-01T00:00:00.000Z')
const FIRST = new Date('0001-01-01T00:00:00.000Z')
const LAST = new Date('9999-12-31T23:59:59.999Z')
const MS = 1000

/** Whether `run` throws `AI_TOKENS_INVALID_QUERY`, with the arguments it names. */
function refusal(run: () => unknown): { code: string; details: unknown } | null {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(AiTokensException)
    const body = (error as AiTokensException).getResponse() as {
      error: { code: string; details: unknown }
    }
    return body.error
  }
  return null
}

async function refused(
  promise: Promise<unknown>
): Promise<{ code: string; details: unknown } | null> {
  try {
    await promise
  } catch (error) {
    return (
      (error as AiTokensException).getResponse() as { error: { code: string; details: unknown } }
    ).error
  }
  return null
}

/** The admin bounds the reads run under, built when a test asks, not while the file loads. */
function bounds(): ReturnType<typeof resolveAdminOptions> {
  return resolveAdminOptions({}, 500)
}

function context(store: IAiTokensStore): AdminReadContext {
  return {
    store,
    wallets: {
      enabled: true,
      creditRateNanoUsd: 1_000_000n,
      overdraftNanoUsd: 0n,
      burnOrder: 'expiry'
    },
    bounds: bounds()
  }
}

describe('a date outside the years 1 to 9999', () => {
  it.each([
    ['below year 1', BELOW],
    ['above year 9999', ABOVE]
  ])('is refused in from and to when %s', (_name, bad) => {
    expect(refusal(() => range(bad, undefined, bounds()))?.code).toBe('AI_TOKENS_INVALID_QUERY')
    expect(refusal(() => range(undefined, bad, bounds()))?.code).toBe('AI_TOKENS_INVALID_QUERY')
    expect(refusal(() => window(bad, new Date(bad.getTime() + MS), bounds()))?.code).toBe(
      'AI_TOKENS_INVALID_QUERY'
    )
    expect(refusal(() => window(new Date(bad.getTime() - MS), bad, bounds()))?.code).toBe(
      'AI_TOKENS_INVALID_QUERY'
    )
  })

  it('is accepted at the first and the last storable instant, next to a neighbour inside the window', () => {
    expect(range(FIRST, undefined, bounds()).from).toEqual(FIRST)
    expect(range(undefined, LAST, bounds()).to).toEqual(LAST)
    expect(window(FIRST, new Date(FIRST.getTime() + MS), bounds()).from).toEqual(FIRST)
    expect(window(new Date(LAST.getTime() - MS), LAST, bounds()).to).toEqual(LAST)
  })

  it.each([
    ['entry cursor', (text: string) => entryAfter(['0', text, 'id'])],
    ['budget cursor', (text: string) => budgetAfter([text, 'id'])],
    [
      'price cursor (effectiveFrom)',
      (text: string) => priceAfter(['p', 'm', 'chat', 'standard', text, 'id', FIRST.toISOString()])
    ],
    [
      'price cursor (judged at)',
      (text: string) => priceAfter(['p', 'm', 'chat', 'standard', FIRST.toISOString(), 'id', text])
    ]
  ])('is refused as an invalid cursor in the %s and the limits pass', (_name, decode) => {
    for (const bad of [BELOW, ABOVE]) {
      expect(refusal(() => decode(bad.toISOString()))?.code).toBe('AI_TOKENS_INVALID_QUERY')
    }
    expect(() => decode(FIRST.toISOString())).not.toThrow()
    expect(() => decode(LAST.toISOString())).not.toThrow()
  })

  it('is refused in `at` of the price read and in a wallet read, without asking the store', async () => {
    const listPricesAt = jest.fn(() => Promise.resolve([]))
    const listEntriesAfter = jest.fn(() => Promise.resolve([]))
    const store = { ...makeFullStore(), listPricesAt, listEntriesAfter } as IAiTokensStore
    for (const bad of [BELOW, ABOVE]) {
      const at = await refused(listPrices(context(store), { at: bad }))
      expect(at?.code).toBe('AI_TOKENS_INVALID_QUERY')
      expect(JSON.stringify(at?.details)).toContain('at')
      const from = await refused(
        listWalletEntries(context(store), {
          tenantId: 't',
          owner: { type: 'user', id: 'u' },
          from: bad
        })
      )
      expect(from?.code).toBe('AI_TOKENS_INVALID_QUERY')
    }
    expect(listPricesAt).not.toHaveBeenCalled()
    expect(listEntriesAfter).not.toHaveBeenCalled()
    await expect(listPrices(context(store), { at: FIRST })).resolves.toBeDefined()
    await expect(listPrices(context(store), { at: LAST })).resolves.toBeDefined()
  })
})
