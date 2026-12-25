/**
 * @fileoverview How the usage reads wait for the promise of a store: through `settled`, so a promise a host planted a `then` on is refused
 * for the groups, the totals, the snapshot the exports read and one record, and that the snapshot asks the store for the groups once.
 * @layer test
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { IAiTokensStore, UsageSummary } from '@bymax-one/nest-ai-tokens'
import { makeFullStore } from '../../test/fakes/full-store'
import { resolveAdminOptions } from './admin-options'
import type { AdminReadContext } from './admin-reads-common'
import { getUsageRecord, summarizeUsage, summarizeUsageSnapshot } from './admin-usage-reads'

/** One group of a summary. */
const GROUP: UsageSummary = {
  group: { feature: 'a' },
  records: 2,
  totalTokens: 300,
  tokens: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    reasoning: 0,
    audioIn: 0,
    audioOut: 0,
    imageIn: 0,
    imageOut: 0
  },
  rawCostNanoUsd: 1000n,
  surchargeNanoUsd: 250n,
  billedCostNanoUsd: 100n,
  cacheSavingsNanoUsd: 40n
}

/** A promise the host planted a `then` on. */
function planted<T>(value: T): Promise<T> {
  return Object.assign(Promise.resolve(value), { then: () => undefined })
}

/** The context of a read over a store. */
function context(store: IAiTokensStore): AdminReadContext {
  return {
    store,
    wallets: { enabled: false },
    bounds: resolveAdminOptions({ defaultPageSize: 2, maxPageSize: 5, timeoutMs: 10_000 }, 500)
  }
}

const ASK = {
  tenantId: 't1',
  from: new Date('2026-02-01T00:00:00.000Z'),
  to: new Date('2026-02-02T00:00:00.000Z'),
  groupBy: ['feature']
}

/** The code of the refusal a promise rejects with. */
async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(AiTokensException)
    return ((error as AiTokensException).getResponse() as { error: { code: string } }).error.code
  }
  throw new Error('expected a refusal')
}

describe('the usage reads wait for the promise of a store through settled', () => {
  /** The groups, the totals and the snapshot each refuse the planted promise. */
  it.each([
    ['groups', 1, summarizeUsage],
    ['totals', 0, summarizeUsage],
    ['snapshot', 1, summarizeUsageSnapshot]
  ])('refuses a planted promise for the %s', async (_name, depth, read) => {
    const summarize = jest.fn((_filter: unknown, by: string[]) =>
      by.length === depth ? planted([]) : Promise.resolve([GROUP])
    )
    const store: IAiTokensStore = { ...makeFullStore(), summarize }
    expect(await codeOf(read(context(store), ASK))).toBe('AI_TOKENS_INVALID_CONFIG')
  })

  /** One record refuses it too. */
  it('refuses a planted promise for a record', async () => {
    const find = jest.fn(() => planted(null))
    const store: IAiTokensStore = { ...makeFullStore(), findByIdForTenant: find }
    const read = getUsageRecord(context(store), { tenantId: 't1', recordId: 'r1' })
    expect(await codeOf(read)).toBe('AI_TOKENS_INVALID_CONFIG')
  })

  /** The snapshot asks the store for the groups and for nothing else. */
  it('reads the groups of a snapshot once and no grand total', async () => {
    const summarize = jest.fn(() => Promise.resolve([GROUP]))
    const store: IAiTokensStore = { ...makeFullStore(), summarize }
    expect(await summarizeUsageSnapshot(context(store), ASK)).toHaveLength(1)
    expect(summarize).toHaveBeenCalledTimes(1)
    expect(summarize).toHaveBeenCalledWith(expect.anything(), ['feature'], 1001)
  })
})
