/**
 * @fileoverview The usage reads of the admin service: how a summary is grouped, ordered, cut and resumed, what its totals cover, how a record
 * of another tenant is kept out, what a store without an optional method gets, that a read never writes, and how a failure of the store
 * reaches a caller.
 * @layer test
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { IAiTokensStore, UsageRecord, UsageSummary } from '@bymax-one/nest-ai-tokens'
import { makeFullStore } from '../../test/fakes/full-store'
import { encodeCursor, queryId } from './admin-cursor'
import { resolveAdminOptions } from './admin-options'
import type { AdminReadContext } from './admin-reads-common'
import { getUsageRecord, summarizeUsage, summarizeUsageSnapshot } from './admin-usage-reads'

/** The names of the ledger methods that write. */
const WRITES = ['append', 'transition'] as const

/** The fake store plus the number of write calls it received. */
interface Fake {
  readonly store: IAiTokensStore
  readonly methods: Record<string, jest.Mock>
  writes: () => number
}

/** One summary row for a group, with the figures a row needs. */
function group(keys: Record<string, string>, over: Partial<UsageSummary> = {}): UsageSummary {
  return {
    group: keys,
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
    rawCostNanoUsd: 1_000n,
    surchargeNanoUsd: 250n,
    billedCostNanoUsd: 1_250n,
    cacheSavingsNanoUsd: 40n,
    ...over
  }
}

/** The grand-total row of a filter. */
const GRAND = group({}, { records: 9, totalTokens: 900, billedCostNanoUsd: 9_999n })

/** One ledger record, with everything a view reads. */
function record(over: Partial<UsageRecord> = {}): UsageRecord {
  return {
    id: 'r1',
    tenantId: 't1',
    scope: { type: 'user', id: 'u1' },
    provider: 'openai',
    model: 'gpt-x',
    operation: 'chat',
    serviceTier: 'standard',
    feature: 'chat',
    tags: ['a'],
    inputTokens: 1,
    outputTokens: 2,
    cacheReadTokens: 3,
    cacheWrite5mTokens: 4,
    cacheWrite1hTokens: 5,
    reasoningTokens: 6,
    audioInTokens: 7,
    audioOutTokens: 8,
    imageInTokens: 9,
    imageOutTokens: 10,
    totalTokens: 55,
    priceVersionId: 'p1',
    rawCostNanoUsd: 100n,
    surchargeNanoUsd: 20n,
    billedCostNanoUsd: 120n,
    markupMultiplier: 1.2,
    currency: 'USD',
    priceMissing: false,
    status: 'posted',
    idempotencyKey: 'secret-key',
    requestId: 'req-1',
    isSystemCost: false,
    enforced: true,
    prevHash: 'prev',
    hash: 'hash',
    occurredAt: new Date('2026-02-01T00:00:00.000Z'),
    createdAt: new Date('2026-02-01T00:00:01.000Z'),
    updatedAt: new Date('2026-02-01T00:00:02.000Z'),
    ...over
  }
}

/** A store with the ledger reads, which counts every write; `without` leaves methods out, `over` replaces them. */
function fake(without: readonly string[] = [], over: Record<string, jest.Mock> = {}): Fake {
  const methods: Record<string, jest.Mock> = {
    summarize: jest.fn((_filter: unknown, by: string[]) =>
      Promise.resolve(
        by.length === 0
          ? [GRAND]
          : [
              group({ feature: 'a' }, { billedCostNanoUsd: 100n }),
              group({ feature: 'b' }, { billedCostNanoUsd: 300n }),
              group({ feature: 'c' }, { billedCostNanoUsd: 300n })
            ]
      )
    ),
    findByIdForTenant: jest.fn(() => Promise.resolve(record())),
    ...over
  }
  const kept = Object.fromEntries(
    Object.entries(methods).filter(([name]) => !without.includes(name))
  )
  const writes: Record<string, jest.Mock> = {}
  for (const name of WRITES) writes[name] = jest.fn(() => Promise.reject(new Error('a read wrote')))
  return {
    store: { ...makeFullStore(), ...writes, ...kept },
    methods: kept,
    writes: () => WRITES.reduce((sum, name) => sum + (writes[name]?.mock.calls.length ?? 0), 0)
  }
}

/** The context of a read over `store`. */
function context(store: IAiTokensStore, maxGroups = 1000, timeoutMs = 10_000): AdminReadContext {
  return {
    store,
    wallets: { enabled: false },
    bounds: resolveAdminOptions({ defaultPageSize: 2, maxPageSize: 5, maxGroups, timeoutMs }, 500)
  }
}

/** The code and details of the refusal a promise rejects with. */
async function refusal(promise: Promise<unknown>): Promise<{ code: string; details: unknown }> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(AiTokensException)
    const body = (error as AiTokensException).getResponse() as {
      error: { code: string; details: unknown }
    }
    return body.error
  }
  throw new Error('expected a refusal')
}

/** The arguments of a summary of one day of one tenant. */
function args(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 't1',
    from: new Date('2026-02-01T00:00:00.000Z'),
    to: new Date('2026-02-02T00:00:00.000Z'),
    groupBy: ['feature'],
    ...over
  }
}

/** The filter the fake's summarize received on call `call`. */
function filterOf(f: Fake, call: number): unknown {
  const calls = f.methods.summarize?.mock.calls as unknown[][] | undefined
  return calls?.[call]?.[0]
}

describe('summarizeUsage', () => {
  /** Groups come largest first, equal measures by key, with totals of the whole filter and the store asked for both. */
  it('orders by billed cost, then by key, and totals the whole filter', async () => {
    const f = fake()
    const page = await summarizeUsage(context(f.store), args({ limit: 5 }))
    expect(page.items.map((item) => item.group)).toEqual([
      { feature: 'b' },
      { feature: 'c' },
      { feature: 'a' }
    ])
    expect(page.items[0]).toEqual({
      group: { feature: 'b' },
      calls: 2,
      totalTokens: 300,
      rawCostNanoUsd: '1000',
      surchargeNanoUsd: '250',
      billedCostNanoUsd: '300',
      cacheSavingsNanoUsd: '40'
    })
    expect(page.totals).toEqual({
      calls: 9,
      totalTokens: 900,
      rawCostNanoUsd: '1000',
      surchargeNanoUsd: '250',
      billedCostNanoUsd: '9999',
      cacheSavingsNanoUsd: '40'
    })
    expect(page.nextCursor).toBeNull()
    expect(f.methods.summarize).toHaveBeenCalledTimes(2)
    expect(f.methods.summarize).toHaveBeenNthCalledWith(1, expect.anything(), ['feature'])
    expect(f.methods.summarize).toHaveBeenNthCalledWith(2, expect.anything(), [])
  })

  /** The filter carries the tenant, the status default, the filters given, and an end one millisecond before the exclusive end. */
  it('asks the store for the tenant, the scope, the filters and a window that ends before its end', async () => {
    const f = fake()
    await summarizeUsage(
      context(f.store),
      args({
        scope: { type: 'team', id: 'x1' },
        filters: { provider: 'openai', operation: 'chat', serviceTier: 'flex', isSystemCost: true }
      })
    )
    const expected = {
      tenantId: 't1',
      scope: { type: 'team', id: 'x1' },
      provider: 'openai',
      operation: 'chat',
      serviceTier: 'flex',
      isSystemCost: true,
      status: ['posted', 'reversed'],
      from: new Date('2026-02-01T00:00:00.000Z'),
      to: new Date('2026-02-01T23:59:59.999Z')
    }
    expect(filterOf(f, 0)).toEqual(expected)
    expect(filterOf(f, 1)).toEqual(expected)
  })

  /** A filter that matches nothing has no totals row, and the totals are zero rather than absent. */
  it('answers zero totals and no items when nothing matches', async () => {
    const f = fake([], { summarize: jest.fn(() => Promise.resolve([])) })
    const page = await summarizeUsage(context(f.store), args())
    expect(page.items).toEqual([])
    expect(page.nextCursor).toBeNull()
    expect(page.totals).toEqual({
      calls: 0,
      totalTokens: 0,
      rawCostNanoUsd: '0',
      surchargeNanoUsd: '0',
      billedCostNanoUsd: '0',
      cacheSavingsNanoUsd: '0'
    })
  })

  /** Calls and tokens are ordered by their own measure, and two dimensions give a key of two values. */
  it.each([
    ['calls', ['x', 'y', 'z']],
    ['totalTokens', ['z', 'y', 'x']]
  ] as const)('orders by %s', async (measure, keys) => {
    const rows = [
      group({ feature: 'x', model: 'm' }, { records: 9, totalTokens: 1 }),
      group({ feature: 'y', model: 'm' }, { records: 5, totalTokens: 2 }),
      group({ feature: 'z', model: 'm' }, { records: 1, totalTokens: 3 })
    ]
    const f = fake([], {
      summarize: jest.fn((_f: unknown, by: string[]) =>
        Promise.resolve(by.length === 0 ? [GRAND] : rows)
      )
    })
    const page = await summarizeUsage(
      context(f.store),
      args({ groupBy: ['feature', 'model'], orderBy: measure, limit: 5 })
    )
    expect(page.items.map((item) => item.group.feature)).toEqual(keys)
    expect(page.items[0]?.group).toEqual({ feature: keys[0], model: 'm' })
  })

  /** Ties on the first dimension fall to the second, and a group that lacks a dimension reads as empty text. */
  it.each([
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0]
  ])(
    'breaks a tie on the second dimension, whatever the order of the store (%j)',
    async (...at) => {
      const all = [
        group({ feature: 'a', model: 'z' }),
        group({ feature: 'a', model: 'b' }),
        group({ feature: 'a' })
      ]
      const rows = at.map((index) => all[index])
      const f = fake([], {
        summarize: jest.fn((_f: unknown, by: string[]) =>
          Promise.resolve(by.length === 0 ? [GRAND] : rows)
        )
      })
      const page = await summarizeUsage(
        context(f.store),
        args({ groupBy: ['feature', 'model'], limit: 5 })
      )
      expect(page.items.map((item) => item.group.model)).toEqual(['', 'b', 'z'])
    }
  )

  /** A page is cut at the limit, a cursor resumes after exactly the last group of the page, and the totals do not change. */
  it('cuts a page, resumes it by cursor and keeps the totals of the whole filter', async () => {
    const f = fake()
    const first = await summarizeUsage(context(f.store), args({ limit: 2 }))
    expect(first.items.map((item) => item.group.feature)).toEqual(['b', 'c'])
    expect(first.nextCursor).not.toBeNull()
    const second = await summarizeUsage(
      context(f.store),
      args({ limit: 2, cursor: first.nextCursor })
    )
    expect(second.items.map((item) => item.group.feature)).toEqual(['a'])
    expect(second.nextCursor).toBeNull()
    expect(second.totals).toEqual(first.totals)
  })

  /** A compensating record is posted with negated tokens and cost, so a group that holds one without its original can have a negative measure and a page may end on it. */
  it.each([
    ['billedCost', 'billedCostNanoUsd', -50n, -200n],
    ['totalTokens', 'totalTokens', -50, -200]
  ] as const)('pages over groups whose %s is negative', async (orderBy, field, middle, last) => {
    const f = fake([], {
      summarize: jest.fn((_filter: unknown, by: string[]) =>
        Promise.resolve(
          by.length === 0
            ? [GRAND]
            : [
                group({ feature: 'a' }, { [field]: field === 'totalTokens' ? 100 : 100n }),
                group({ feature: 'b' }, { [field]: middle }),
                group({ feature: 'c' }, { [field]: last })
              ]
        )
      )
    })
    const first = await summarizeUsage(context(f.store), args({ orderBy, limit: 2 }))
    expect(first.items.map((item) => item.group.feature)).toEqual(['a', 'b'])
    const second = await summarizeUsage(
      context(f.store),
      args({ orderBy, limit: 2, cursor: first.nextCursor })
    )
    expect(second.items.map((item) => item.group.feature)).toEqual(['c'])
    expect(second.nextCursor).toBeNull()
  })

  /** A scope group is named `type:id` and the id may be as long as the longest text, so a page that ends on one still gets a cursor that reads back. */
  it('pages over scope groups whose key is as long as a scope id allows', async () => {
    const id = 'u'.repeat(256)
    const f = fake([], {
      summarize: jest.fn((_filter: unknown, by: string[]) =>
        Promise.resolve(
          by.length === 0
            ? [GRAND]
            : [
                group({ scope: `user:${id}` }, { billedCostNanoUsd: 300n }),
                group({ scope: 'user:b' }, { billedCostNanoUsd: 200n }),
                group({ scope: 'user:c' }, { billedCostNanoUsd: 100n })
              ]
        )
      )
    })
    const first = await summarizeUsage(context(f.store), args({ groupBy: ['scope'], limit: 1 }))
    expect(first.items.map((item) => item.group.scope)).toEqual([`user:${id}`])
    const second = await summarizeUsage(
      context(f.store),
      args({ groupBy: ['scope'], limit: 1, cursor: first.nextCursor })
    )
    expect(second.items.map((item) => item.group.scope)).toEqual(['user:b'])
  })

  /** A record may carry no feature, so a group value may be empty; a page that ends on an empty group still gets a cursor that reads back. */
  it('pages over groups whose value is the empty string', async () => {
    const f = fake([], {
      summarize: jest.fn((_filter: unknown, by: string[]) =>
        Promise.resolve(
          by.length === 0
            ? [GRAND]
            : [
                group({ feature: '' }, { billedCostNanoUsd: 100n }),
                group({ feature: 'chat' }, { billedCostNanoUsd: 50n })
              ]
        )
      )
    })
    const first = await summarizeUsage(context(f.store), args({ limit: 1 }))
    expect(first.items.map((item) => item.group.feature)).toEqual([''])
    const second = await summarizeUsage(
      context(f.store),
      args({ limit: 1, cursor: first.nextCursor })
    )
    expect(second.items.map((item) => item.group.feature)).toEqual(['chat'])
    expect(second.nextCursor).toBeNull()
  })

  /** A record text has no length bound of its own, so a page may end on a group value far longer than an identifier. */
  it('pages over a group whose value is a long text', async () => {
    const long = 'f'.repeat(1000)
    const f = fake([], {
      summarize: jest.fn((_filter: unknown, by: string[]) =>
        Promise.resolve(
          by.length === 0
            ? [GRAND]
            : [
                group({ feature: long }, { billedCostNanoUsd: 100n }),
                group({ feature: 'chat' }, { billedCostNanoUsd: 50n })
              ]
        )
      )
    })
    const first = await summarizeUsage(context(f.store), args({ limit: 1 }))
    expect(first.items.map((item) => item.group.feature)).toEqual([long])
    const second = await summarizeUsage(
      context(f.store),
      args({ limit: 1, cursor: first.nextCursor })
    )
    expect(second.items.map((item) => item.group.feature)).toEqual(['chat'])
  })

  /** A page that holds exactly the groups left has no next page. */
  it('answers no cursor when the page holds every group that is left', async () => {
    const f = fake()
    const all = await summarizeUsage(context(f.store), args({ limit: 3 }))
    expect(all.items).toHaveLength(3)
    expect(all.nextCursor).toBeNull()
  })

  /** More groups than `maxGroups` is refused whole: nothing is cut to fit. */
  it('refuses more groups than the configured ceiling', async () => {
    const f = fake()
    expect(await refusal(summarizeUsage(context(f.store, 2), args()))).toMatchObject({
      code: 'AI_TOKENS_LIMIT_EXCEEDED',
      details: { argument: 'groupBy' }
    })
    await expect(summarizeUsage(context(f.store, 3), args())).resolves.toBeDefined()
  })

  /** Every argument that does not hold is refused naming itself. */
  it.each([
    ['a missing tenant', { tenantId: undefined }, 'tenantId'],
    ['a missing end', { to: undefined }, 'to'],
    ['a missing start', { from: undefined }, 'from'],
    ['no dimension', { groupBy: [] }, 'groupBy'],
    ['three dimensions', { groupBy: ['feature', 'model', 'day'] }, 'groupBy'],
    ['a repeated dimension', { groupBy: ['model', 'model'] }, 'groupBy'],
    ['an unknown dimension', { groupBy: ['tag'] }, 'groupBy'],
    ['a dimension that is no list', { groupBy: 'feature' }, 'groupBy'],
    ['an unknown measure', { orderBy: 'rawCost' }, 'orderBy'],
    ['a scope of an unknown kind', { scope: { type: 'org', id: 'o1' } }, 'scope'],
    ['a scope without an id', { scope: { type: 'user' } }, 'scope'],
    ['a filter that is not one', { filters: { colour: 'red' } }, 'filters'],
    ['an operation that is not one', { filters: { operation: 'sing' } }, 'filters'],
    ['a tier that is not one', { filters: { serviceTier: 'gold' } }, 'filters'],
    ['a system flag that is no boolean', { filters: { isSystemCost: 'yes' } }, 'filters'],
    ['a feature with a control character', { filters: { feature: 'a‮b' } }, 'filters'],
    ['a provider with a control character', { filters: { provider: 'a‮b' } }, 'filters'],
    ['a model with a control character', { filters: { model: 'a‮b' } }, 'filters'],
    [
      'a known filter beside an unknown one',
      { filters: { feature: 'f', colour: 'red' } },
      'filters'
    ],
    ['an unknown page size', { limit: 0 }, 'limit']
  ])('refuses %s', async (_name, over, argument) => {
    const f = fake()
    expect(await refusal(summarizeUsage(context(f.store), args(over)))).toMatchObject({
      code: 'AI_TOKENS_INVALID_QUERY',
      details: { argument }
    })
    expect(f.methods.summarize).not.toHaveBeenCalled()
  })

  /** A window above `maxWindowMs` and a page above `maxPageSize` are refused as exceeding a bound. */
  it('refuses a window and a page above their bounds', async () => {
    const f = fake()
    const long = args({ to: new Date('2028-02-02T00:00:00.000Z') })
    expect(await refusal(summarizeUsage(context(f.store), long))).toMatchObject({
      code: 'AI_TOKENS_LIMIT_EXCEEDED',
      details: { argument: 'to' }
    })
    expect(await refusal(summarizeUsage(context(f.store), args({ limit: 6 })))).toMatchObject({
      code: 'AI_TOKENS_LIMIT_EXCEEDED',
      details: { argument: 'limit' }
    })
  })

  /** A cursor is tied to the read that made it: other arguments, a malformed measure or a wrong key length are refused. */
  it('refuses a cursor of another read and a cursor that is malformed', async () => {
    const f = fake()
    const made = await summarizeUsage(context(f.store), args({ limit: 1 }))
    const other = args({ limit: 1, orderBy: 'calls', cursor: made.nextCursor })
    expect(await refusal(summarizeUsage(context(f.store), other))).toMatchObject({
      code: 'AI_TOKENS_INVALID_QUERY',
      details: { argument: 'cursor' }
    })
    const id = queryId({
      read: 'usageSummary',
      tenantId: 't1',
      scope: undefined,
      from: '2026-02-01T00:00:00.000Z',
      to: '2026-02-02T00:00:00.000Z',
      groupBy: ['feature'],
      filters: {},
      orderBy: 'billedCost'
    })
    const refused = [
      ['x', 'a'],
      ['-0', 'a'],
      ['007', 'a'],
      ['+5', 'a'],
      ['--5', 'a'],
      ['-', 'a'],
      ['1x', 'a'],
      ['5'],
      ['5', 'a', 'b']
    ]
    for (const position of refused) {
      const cursor = encodeCursor(id, position)
      expect(await refusal(summarizeUsage(context(f.store), args({ cursor })))).toMatchObject({
        code: 'AI_TOKENS_INVALID_QUERY',
        details: { argument: 'cursor' }
      })
    }
    const good = encodeCursor(id, ['300', 'b'])
    const page = await summarizeUsage(context(f.store), args({ cursor: good, limit: 5 }))
    expect(page.items.map((item) => item.group.feature)).toEqual(['c', 'a'])
  })

  /** A store without `summarize` is not supported, and the read does not fall back to the rows of the ledger. */
  it('is not supported by a store without summarize and reads no rows instead', async () => {
    const f = fake(['summarize'])
    const query = jest.fn(() => Promise.resolve([]))
    const store: IAiTokensStore = { ...f.store, query }
    expect(await refusal(summarizeUsage(context(store), args()))).toMatchObject({
      code: 'AI_TOKENS_NOT_SUPPORTED',
      details: { method: 'summarize' }
    })
    expect(query).not.toHaveBeenCalled()
  })

  /** A store that fails, or answers with no list, shows no detail of its failure. */
  it.each([
    ['a failure', jest.fn(() => Promise.reject(new Error('password=hunter2')))],
    ['no list for the groups', jest.fn(() => Promise.resolve('x'))],
    [
      'a figure that is no integer',
      jest.fn(() => Promise.resolve([group({ a: 'b' }, { records: 1.5 })]))
    ]
  ])('answers %s as an unavailable store', async (_name, summarize) => {
    const f = fake([], { summarize })
    const error = await refusal(summarizeUsage(context(f.store), args({ orderBy: 'calls' })))
    expect(error).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'failed' }
    })
    expect(JSON.stringify(error)).not.toContain('hunter2')
  })

  /** A store that answers the totals with no list is unavailable too. */
  it('answers totals that are no list as an unavailable store', async () => {
    const f = fake([], {
      summarize: jest.fn((_f: unknown, by: string[]) => Promise.resolve(by.length === 0 ? 'x' : []))
    })
    expect(await refusal(summarizeUsage(context(f.store), args()))).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE'
    })
  })

  /** A row that no view can map is a failed store, with no detail of the row. */
  it.each([
    [
      'a group',
      (by: string[]) =>
        by.length === 0 ? [GRAND] : [{ ...group({ feature: 'a' }), billedCostNanoUsd: undefined }]
    ],
    [
      'the totals',
      (by: string[]) => (by.length === 0 ? [{ ...GRAND, billedCostNanoUsd: undefined }] : [])
    ]
  ])('answers %s that cannot be mapped as an unavailable store', async (_name, answerFor) => {
    const f = fake([], {
      summarize: jest.fn((_f: unknown, by: string[]) => Promise.resolve(answerFor(by)))
    })
    expect(await refusal(summarizeUsage(context(f.store), args()))).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'failed' }
    })
  })

  /** After the signal fired during the first answer, the totals are not asked for. */
  it('does not ask for the totals once the read was aborted', async () => {
    const controller = new AbortController()
    const summarize = jest.fn(() => {
      controller.abort()
      return Promise.resolve([group({ feature: 'a' })])
    })
    const f = fake([], { summarize })
    expect(
      await refusal(summarizeUsage(context(f.store), args({ signal: controller.signal })))
    ).toMatchObject({ code: 'AI_TOKENS_STORE_UNAVAILABLE' })
    expect(summarize).toHaveBeenCalledTimes(1)
  })

  /** After the time limit passed during the first answer, the totals are not asked for. */
  it('does not ask for the totals once the time limit passed', async () => {
    const summarize = jest.fn(
      () =>
        new Promise<UsageSummary[]>((resolve) =>
          setTimeout(() => {
            resolve([])
          }, 60)
        )
    )
    const f = fake([], { summarize })
    expect(await refusal(summarizeUsage(context(f.store, 1000, 20), args()))).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE'
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(summarize).toHaveBeenCalledTimes(1)
  })

  /** A promise the host planted a `then` on is refused for the groups and for the totals, as every other read refuses it. */
  it.each([
    ['groups', 1],
    ['totals', 0]
  ])('refuses a planted promise for the %s', async (_name, depth) => {
    const planted = Object.assign(Promise.resolve([]), { then: () => undefined })
    const f = fake([], {
      summarize: jest.fn((_f: unknown, by: string[]) =>
        by.length === depth ? planted : Promise.resolve([group({ feature: 'a' })])
      )
    })
    expect(await refusal(summarizeUsage(context(f.store), args()))).toMatchObject({
      code: 'AI_TOKENS_INVALID_CONFIG'
    })
  })

  /** The same refusal for the snapshot the exports read. */
  it('refuses a planted promise for the groups of a snapshot', async () => {
    const planted = Object.assign(Promise.resolve([]), { then: () => undefined })
    const f = fake([], { summarize: jest.fn(() => planted) })
    expect(await refusal(summarizeUsageSnapshot(context(f.store), args()))).toMatchObject({
      code: 'AI_TOKENS_INVALID_CONFIG'
    })
  })

  /** The snapshot asks for the groups and for nothing else. */
  it('reads the groups of a snapshot once and no grand total', async () => {
    const f = fake()
    expect(await summarizeUsageSnapshot(context(f.store), args())).toHaveLength(3)
    expect(f.methods.summarize).toHaveBeenCalledTimes(1)
  })

  /** A store that never answers is unavailable at the time limit, for the groups as for the totals. */
  it('answers a store that never answers as unavailable at the time limit', async () => {
    const f = fake([], { summarize: jest.fn(() => new Promise<never>(() => undefined)) })
    expect(await refusal(summarizeUsage(context(f.store, 1000, 20), args()))).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE'
    })
    expect(f.writes()).toBe(0)
  })

  /** A caller's aborted signal stops the read as unavailable, and the store is not asked. */
  it('stops at an aborted signal', async () => {
    const f = fake()
    const controller = new AbortController()
    controller.abort()
    expect(
      await refusal(summarizeUsage(context(f.store), args({ signal: controller.signal })))
    ).toMatchObject({ code: 'AI_TOKENS_STORE_UNAVAILABLE' })
  })

  /** Each text filter reaches the store as given. */
  it.each(['feature', 'provider', 'model'])('passes the %s filter on', async (name) => {
    const f = fake()
    await summarizeUsage(context(f.store), args({ filters: { [name]: 'v' } }))
    expect(filterOf(f, 0)).toMatchObject({ [name]: 'v' })
  })

  /** A summary never writes, whatever it finds. */
  it('writes nothing', async () => {
    const f = fake()
    await summarizeUsage(context(f.store), args())
    expect(f.writes()).toBe(0)
  })
})

describe('getUsageRecord', () => {
  /** The view holds the record's facts and none of its key, request id or hash chain. */
  it('returns the view of a record without its key, request id or hashes', async () => {
    const f = fake()
    const view = await getUsageRecord(context(f.store), { tenantId: 't1', recordId: 'r1' })
    expect(view).toMatchObject({
      id: 'r1',
      tenantId: 't1',
      occurredAt: '2026-02-01T00:00:00.000Z',
      createdAt: '2026-02-01T00:00:01.000Z',
      scope: { type: 'user', id: 'u1' },
      beneficiary: null,
      requestedModel: null,
      tags: ['a'],
      tokens: { input: 1, output: 2, cacheRead: 3, total: 55, imageOut: 10 },
      extraUnits: null,
      rawCostNanoUsd: '100',
      surchargeNanoUsd: '20',
      billedCostNanoUsd: '120',
      reversedByRecordId: null,
      reversesRecordId: null,
      correlationId: null,
      systemCostCategory: null
    })
    const text = JSON.stringify(view)
    for (const hidden of ['secret-key', 'req-1', 'prev', 'hash', 'walletId']) {
      expect(text).not.toContain(hidden)
    }
    expect(f.methods.findByIdForTenant).toHaveBeenCalledWith('t1', 'r1')
  })

  /** Every optional field of a record shows when the record has it. */
  it('shows the optional fields a record has', async () => {
    const f = fake([], {
      findByIdForTenant: jest.fn(() =>
        Promise.resolve(
          record({
            beneficiary: { type: 'team', id: 'b1' },
            requestedModel: 'gpt-y',
            extraUnits: { searches: 3 },
            reversedByRecordId: 'r2',
            reversesRecordId: 'r0',
            correlationId: 'c1',
            systemCostCategory: 'sys'
          })
        )
      )
    })
    const view = await getUsageRecord(context(f.store), { tenantId: 't1', recordId: 'r1' })
    expect(view).toMatchObject({
      beneficiary: { type: 'team', id: 'b1' },
      requestedModel: 'gpt-y',
      extraUnits: { searches: 3 },
      reversedByRecordId: 'r2',
      reversesRecordId: 'r0',
      correlationId: 'c1',
      systemCostCategory: 'sys'
    })
  })

  /** No such record in the tenant is `null`, which is what another tenant's id also gets from a store that keys by tenant. */
  it('answers null when the tenant has no such record', async () => {
    const f = fake([], { findByIdForTenant: jest.fn(() => Promise.resolve(null)) })
    expect(await getUsageRecord(context(f.store), { tenantId: 't1', recordId: 'other' })).toBeNull()
  })

  /** A promise the host planted a `then` on is refused for a record too. */
  it('refuses a planted promise for a record', async () => {
    const planted = Object.assign(Promise.resolve(null), { then: () => undefined })
    const f = fake([], { findByIdForTenant: jest.fn(() => planted) })
    expect(
      await refusal(getUsageRecord(context(f.store), { tenantId: 't1', recordId: 'r1' }))
    ).toMatchObject({ code: 'AI_TOKENS_INVALID_CONFIG' })
  })

  /** A store that returns another tenant's record is refused, and the record is not shown. */
  it('refuses a record of another tenant that a store returned', async () => {
    const f = fake([], {
      findByIdForTenant: jest.fn(() => Promise.resolve(record({ tenantId: 't2' })))
    })
    const error = await refusal(
      getUsageRecord(context(f.store), { tenantId: 't1', recordId: 'r1' })
    )
    expect(error).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'foreign' }
    })
    expect(JSON.stringify(error)).not.toContain('t2')
  })

  /** A store without the method is not supported, and the id is never looked up without its tenant. */
  it('is not supported without findByIdForTenant and never uses the id alone', async () => {
    const f = fake(['findByIdForTenant'])
    const findById = jest.fn(() => Promise.resolve(record()))
    const store: IAiTokensStore = { ...f.store, findById }
    expect(
      await refusal(getUsageRecord(context(store), { tenantId: 't1', recordId: 'r1' }))
    ).toMatchObject({
      code: 'AI_TOKENS_NOT_SUPPORTED',
      details: { method: 'findByIdForTenant' }
    })
    expect(findById).not.toHaveBeenCalled()
  })

  /** A record that the view cannot map is a failed store, with no detail of the record. */
  it('answers a record that cannot be mapped as an unavailable store', async () => {
    const f = fake([], {
      findByIdForTenant: jest.fn(() => Promise.resolve({ ...record(), createdAt: undefined }))
    })
    expect(
      await refusal(getUsageRecord(context(f.store), { tenantId: 't1', recordId: 'r1' }))
    ).toMatchObject({ code: 'AI_TOKENS_STORE_UNAVAILABLE', details: { reason: 'failed' } })
  })

  /** A bad tenant or record id is refused before the store is asked. */
  it.each([
    ['a missing record id', { tenantId: 't1' }, 'recordId'],
    ['a record id with a line separator', { tenantId: 't1', recordId: 'a b' }, 'recordId'],
    ['a missing tenant', { recordId: 'r1' }, 'tenantId']
  ])('refuses %s', async (_name, given, argument) => {
    const f = fake()
    expect(await refusal(getUsageRecord(context(f.store), given))).toMatchObject({
      code: 'AI_TOKENS_INVALID_QUERY',
      details: { argument }
    })
    expect(f.methods.findByIdForTenant).not.toHaveBeenCalled()
  })

  /** A store that fails shows no detail of its failure, and a read never writes. */
  it('answers a failing store as unavailable and writes nothing', async () => {
    const f = fake([], {
      findByIdForTenant: jest.fn(() => Promise.reject(new Error('password=hunter2')))
    })
    const error = await refusal(
      getUsageRecord(context(f.store), { tenantId: 't1', recordId: 'r1' })
    )
    expect(error).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'failed' }
    })
    expect(JSON.stringify(error)).not.toContain('hunter2')
    expect(f.writes()).toBe(0)
  })
})
