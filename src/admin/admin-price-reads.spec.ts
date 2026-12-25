/**
 * @fileoverview The price read of the admin service: the view of a price row and its state at the instant asked, how a page is cut and
 * resumed, how a cursor is tied to the read, what a store without the method gets, that a read never writes and that no tenant enters it.
 * @layer test
 */
import { runInNewContext } from 'node:vm'

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { IAiTokensStore, PriceVersion } from '@bymax-one/nest-ai-tokens'
import { makeFullStore } from '../../test/fakes/full-store'
import { decodeCursor, encodeCursor, queryId } from './admin-cursor'
import { resolveAdminOptions } from './admin-options'
import { listPrices } from './admin-price-reads'
import type { AdminReadContext } from './admin-reads-common'

/** The names of every pricing store method that writes. */
const WRITES = ['upsertPrice', 'closePrice', 'deletePrice'] as const

/** The instant a read is judged at when the caller gives none. */
const NOW = new Date('2026-03-18T10:30:00.000Z')

/** The fake store plus the number of write calls it received. */
interface Fake {
  readonly store: IAiTokensStore
  readonly methods: Record<string, jest.Mock>
  writes: () => number
}

/** One price row with every rate set, and anything the row overrides. */
function price(id: string, over: Partial<PriceVersion> = {}): PriceVersion {
  return {
    id,
    provider: 'anthropic',
    model: 'claude-x',
    operation: 'chat',
    serviceTier: 'standard',
    inputNanoUsdPerMillion: 3_000_000_000n,
    outputNanoUsdPerMillion: 15_000_000_000n,
    cacheReadNanoUsdPerMillion: 300_000_000n,
    cacheWrite5mNanoUsdPerMillion: 3_750_000_000n,
    cacheWrite1hNanoUsdPerMillion: 6_000_000_000n,
    reasoningNanoUsdPerMillion: 15_000_000_000n,
    audioInNanoUsdPerMillion: 1n,
    audioOutNanoUsdPerMillion: 2n,
    imageInNanoUsdPerMillion: 3n,
    imageOutNanoUsdPerMillion: 4n,
    currency: 'USD',
    effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
    effectiveTo: null,
    source: 'snapshot',
    ...over
  }
}

/** A store with the price read, which counts every write; `without` leaves the method out. */
function fake(without = false, rows: PriceVersion[] = [price('p1'), price('p2')]): Fake {
  const methods: Record<string, jest.Mock> = { listPricesAt: jest.fn(() => Promise.resolve(rows)) }
  const writes: Record<string, jest.Mock> = {}
  for (const name of WRITES) writes[name] = jest.fn(() => Promise.reject(new Error('a read wrote')))
  const store: IAiTokensStore = { ...makeFullStore(), ...writes, ...(without ? {} : methods) }
  return {
    store,
    methods,
    writes: () => WRITES.reduce((sum, name) => sum + (writes[name]?.mock.calls.length ?? 0), 0)
  }
}

/** The context of a read over `store`; the price read needs neither wallets nor budgets. */
function context(store: IAiTokensStore): AdminReadContext {
  return {
    store,
    wallets: { enabled: false },
    now: () => new Date(NOW),
    bounds: resolveAdminOptions({ defaultPageSize: 2, maxPageSize: 5 }, 500)
  }
}

/** The code and details of the refusal a promise rejects with. */
async function refusal(promise: Promise<unknown>): Promise<{ code: string; details: unknown }> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(AiTokensException)
    return (
      (error as AiTokensException).getResponse() as { error: { code: string; details: unknown } }
    ).error
  }
  throw new Error('expected a refusal')
}

/** The query the fake's `listPricesAt` got on call `call`. */
function queryOf(f: Fake, call = 0): Record<string, unknown> {
  const calls = f.methods.listPricesAt?.mock.calls as unknown[][]
  return calls[call]?.[0] as Record<string, unknown>
}

describe('listPrices', () => {
  /** Every rate is shown as a decimal string, with the tier and unit rates when the row has them and null when it has not. */
  it('returns the view of each row, every rate as a decimal string', async () => {
    const f = fake(false, [
      price('p1'),
      price('p2', {
        tierThresholdTokens: 200_000,
        tierInputNanoUsdPerMillion: 6n,
        tierOutputNanoUsdPerMillion: 7n,
        unitRates: { web_search_requests: 10_000_000n },
        effectiveTo: new Date('2026-02-01T00:00:00.000Z')
      })
    ])
    const page = await listPrices(context(f.store), {})
    expect(page.nextCursor).toBeNull()
    expect(page.items[0]).toEqual({
      id: 'p1',
      provider: 'anthropic',
      model: 'claude-x',
      operation: 'chat',
      serviceTier: 'standard',
      inputNanoUsdPerMillion: '3000000000',
      outputNanoUsdPerMillion: '15000000000',
      cacheReadNanoUsdPerMillion: '300000000',
      cacheWrite5mNanoUsdPerMillion: '3750000000',
      cacheWrite1hNanoUsdPerMillion: '6000000000',
      reasoningNanoUsdPerMillion: '15000000000',
      audioInNanoUsdPerMillion: '1',
      audioOutNanoUsdPerMillion: '2',
      imageInNanoUsdPerMillion: '3',
      imageOutNanoUsdPerMillion: '4',
      tierThresholdTokens: null,
      tierInputNanoUsdPerMillion: null,
      tierOutputNanoUsdPerMillion: null,
      unitRates: {},
      currency: 'USD',
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      effectiveTo: null,
      state: 'current',
      source: 'snapshot'
    })
    expect(page.items[1]).toMatchObject({
      tierThresholdTokens: 200_000,
      tierInputNanoUsdPerMillion: '6',
      tierOutputNanoUsdPerMillion: '7',
      unitRates: { web_search_requests: '10000000' },
      effectiveTo: '2026-02-01T00:00:00.000Z'
    })
    expect(f.writes()).toBe(0)
  })

  /** A row that starts after the instant asked is `scheduled`; one that starts at it or before is `current`. */
  it('marks a row that starts after the instant asked as scheduled', async () => {
    const f = fake(false, [
      price('a', { effectiveFrom: new Date(NOW.getTime() - 1) }),
      price('b', { effectiveFrom: new Date(NOW) }),
      price('c', { effectiveFrom: new Date(NOW.getTime() + 1) })
    ])
    const page = await listPrices(context(f.store), { includeScheduled: true, limit: 3 })
    expect(page.items.map((item) => item.state)).toEqual(['current', 'current', 'scheduled'])
  })

  /** The instant asked decides the state, not the clock; the clock stands in only when none is given; neither enters the fingerprint of the cursor. */
  it('judges at the instant given, and at the clock when none is', async () => {
    const f = fake(false, [price('a', { effectiveFrom: new Date('2026-06-01T00:00:00.000Z') })])
    const at = new Date('2026-07-01T00:00:00.000Z')
    const page = await listPrices(context(f.store), { at })
    expect(queryOf(f)).toMatchObject({ at, includeScheduled: false })
    expect(page.items[0]?.state).toBe('current')
    await listPrices(context(f.store), {})
    expect(queryOf(f, 1).at).toEqual(NOW)
    const bare = context(f.store)
    delete (bare as { now?: unknown }).now
    const before = Date.now()
    await listPrices(bare, {})
    expect((queryOf(f, 2).at as Date).getTime()).toBeGreaterThanOrEqual(before)
  })

  /** The caller's `at` is copied, so editing it later cannot change what the store was asked. */
  it('copies the instant given', async () => {
    const f = fake()
    const at = new Date('2026-07-01T00:00:00.000Z')
    await listPrices(context(f.store), { at })
    at.setUTCFullYear(2000)
    expect((queryOf(f).at as Date).toISOString()).toBe('2026-07-01T00:00:00.000Z')
    expect(queryOf(f).at).not.toBe(at)
  })

  /** The store gets the filters that were given, one row more than the page, and nothing about a tenant. */
  it('asks the store for the filters and one row more than the page, with no tenant', async () => {
    const f = fake()
    await listPrices(context(f.store), {
      provider: 'openai',
      modelPrefix: 'gpt-%',
      operation: 'embeddings',
      serviceTier: 'flex',
      includeScheduled: true,
      limit: 3
    })
    expect(queryOf(f)).toEqual({
      at: NOW,
      provider: 'openai',
      modelPrefix: 'gpt-%',
      operation: 'embeddings',
      serviceTier: 'flex',
      includeScheduled: true,
      limit: 4
    })
    // Prices are platform-wide: a tenantId is refused, so it never reads as a narrowing to one tenant.
    expect(await refusal(listPrices(context(f.store), { tenantId: 't1' }))).toMatchObject({
      code: 'AI_TOKENS_INVALID_QUERY',
      details: { argument: 'tenantId' }
    })
    expect(f.methods.listPricesAt).toHaveBeenCalledTimes(1)
  })

  /** A spare row means a next page whose cursor holds the six values of the last row shown and the instant the page was judged at, and resumes after it. */
  it('cuts a page, hands out a cursor and resumes after the last row shown', async () => {
    const f = fake(false, [price('p1'), price('p2'), price('p3')])
    const page = await listPrices(context(f.store), { limit: 2 })
    expect(page.items.map((item) => item.id)).toEqual(['p1', 'p2'])
    const id = queryId({ read: 'prices', includeScheduled: false })
    expect(decodeCursor(page.nextCursor, id)).toEqual([
      'anthropic',
      'claude-x',
      'chat',
      'standard',
      '2026-01-01T00:00:00.000Z',
      'p2',
      NOW.toISOString()
    ])
    await listPrices(context(f.store), { limit: 2, cursor: page.nextCursor })
    expect(queryOf(f, 1)).toMatchObject({
      after: {
        provider: 'anthropic',
        model: 'claude-x',
        operation: 'chat',
        serviceTier: 'standard',
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        id: 'p2'
      }
    })
    expect((await listPrices(context(f.store), { limit: 3 })).nextCursor).toBeNull()
  })

  /** A cursor of another filter or another instant is refused, and so is one that is not a position of this listing. */
  it('refuses a cursor of another read and a cursor that is malformed', async () => {
    const f = fake()
    const id = queryId({ read: 'prices', includeScheduled: false })
    const stamp = '2026-01-01T00:00:00.000Z'
    const ok = ['anthropic', 'claude-x', 'chat', 'standard', stamp, 'p', stamp]
    const bad: unknown[] = [
      encodeCursor(id, ok.slice(0, 5)),
      encodeCursor(id, ok.slice(0, 6)),
      encodeCursor(id, [...ok, 'x']),
      encodeCursor(id, [...ok.slice(0, 4), 'yesterday', 'p', stamp]),
      encodeCursor(id, [...ok.slice(0, 4), '2026-01-01', 'p', stamp]),
      encodeCursor(id, [...ok.slice(0, 6), 'yesterday']),
      encodeCursor(id, [...ok.slice(0, 6), '2026-01-01']),
      encodeCursor(id, [...ok.slice(0, 6), '2026-01-01T00:00:00Z']),
      encodeCursor(id, [...ok.slice(0, 6), '2026-01-01T00:00:00.000+02:00']),
      encodeCursor(id, [...ok.slice(0, 6), '']),
      encodeCursor(id, [...ok.slice(0, 6), '2026-13-01T00:00:00.000Z']),
      encodeCursor(queryId({ read: 'prices', includeScheduled: true }), ok),
      encodeCursor(
        queryId({ read: 'prices', includeScheduled: false, at: '2026-01-01T00:00:00.000Z' }),
        ok
      ),
      'garbage',
      42
    ]
    for (const cursor of bad) {
      expect(await refusal(listPrices(context(f.store), { cursor }))).toMatchObject({
        code: 'AI_TOKENS_INVALID_QUERY',
        details: { argument: 'cursor' }
      })
    }
    expect(f.methods.listPricesAt).not.toHaveBeenCalled()
  })

  /** A cursor made for one instant resumes the read of that instant. */
  it('accepts a cursor made for the same instant', async () => {
    const at = new Date('2026-07-01T00:00:00.000Z')
    const f = fake(false, [price('p1'), price('p2')])
    const page = await listPrices(context(f.store), { at, limit: 1 })
    await listPrices(context(f.store), { at, limit: 1, cursor: page.nextCursor })
    expect(queryOf(f, 1)).toMatchObject({ after: { id: 'p1' } })
  })

  /** A walk without `at` stays at the instant its first page was judged at, even when the clock moves between pages. */
  it('judges every page of a walk without an instant at the instant of its first page', async () => {
    const f = fake(false, [price('p1'), price('p2'), price('p3')])
    let clock = new Date(NOW)
    const moving = { ...context(f.store), now: () => new Date(clock) }
    const page = await listPrices(moving, { limit: 1 })
    clock = new Date(NOW.getTime() + 3_600_000)
    await listPrices(moving, { limit: 1, cursor: page.nextCursor })
    expect(queryOf(f, 1).at).toEqual(NOW)
    const fresh = await listPrices(moving, { limit: 1 })
    expect(fresh.items).toHaveLength(1)
    expect(queryOf(f, 2).at).toEqual(clock)
  })

  /** An instant asked for again wins over the one a cursor carries. */
  it('uses the instant asked for when a cursor of the same query carries another', async () => {
    const at = new Date('2026-07-01T00:00:00.000Z')
    const f = fake(false, [price('p1'), price('p2')])
    const page = await listPrices(context(f.store), { at, limit: 1 })
    await listPrices(context(f.store), { at, limit: 1, cursor: page.nextCursor })
    expect(queryOf(f, 1).at).toEqual(at)
  })

  /** The instant a cursor carries is read back the way `at` is: a date the database can store (year 1 to 9999) in its canonical form, and only that. */
  it('accepts the first and last storable instants in a cursor, as `at` does', async () => {
    const f = fake(false, [price('p1')])
    const id = queryId({ read: 'prices', includeScheduled: false })
    const base = ['anthropic', 'claude-x', 'chat', 'standard', '2026-01-01T00:00:00.000Z', 'p']
    const edges = [new Date('0001-01-01T00:00:00.000Z'), new Date('9999-12-31T23:59:59.999Z')]
    for (const [index, edge] of edges.entries()) {
      await listPrices(context(f.store), { at: edge })
      const cursor = encodeCursor(id, [...base, edge.toISOString()])
      await listPrices(context(f.store), { cursor })
      expect((queryOf(f, index * 2 + 1).at as Date).getTime()).toBe(edge.getTime())
    }
  })

  /** A Date made in another realm is an instant like any other. */
  it('takes the instant asked for from another realm', async () => {
    const f = fake(false, [price('p1')])
    const at = runInNewContext('new Date(1782864000000)') as Date
    const page = await listPrices(context(f.store), { at })
    expect(page.items).toHaveLength(1)
  })

  /** A cursor made for one instant is not a cursor of another: the instant asked for is part of the fingerprint. */
  it('refuses a cursor made for another instant asked for', async () => {
    const f = fake(false, [price('p1'), price('p2')])
    const at = new Date('2026-07-01T00:00:00.000Z')
    const page = await listPrices(context(f.store), { at, limit: 1 })
    expect(
      await refusal(
        listPrices(context(f.store), {
          at: new Date('2026-08-01T00:00:00.000Z'),
          cursor: page.nextCursor
        })
      )
    ).toMatchObject({ code: 'AI_TOKENS_INVALID_QUERY', details: { argument: 'cursor' } })
  })

  /** Every argument is checked before the store is touched, and each refusal names its argument. */
  it('refuses a bad argument before it calls the store', async () => {
    const f = fake()
    const cases: [Record<string, unknown>, string][] = [
      [{ provider: '' }, 'provider'],
      [{ modelPrefix: 5 }, 'modelPrefix'],
      [{ operation: 'dance' }, 'operation'],
      [{ serviceTier: 'gold' }, 'serviceTier'],
      [{ at: '2026-01-01' }, 'at'],
      [{ at: new Date('nope') }, 'at'],
      [{ includeScheduled: 1 }, 'includeScheduled'],
      [{ limit: 0 }, 'limit'],
      [{ signal: 'stop' }, 'signal']
    ]
    for (const [args, argument] of cases) {
      expect(await refusal(listPrices(context(f.store), args))).toMatchObject({
        code: 'AI_TOKENS_INVALID_QUERY',
        details: { argument }
      })
    }
    expect(await refusal(listPrices(context(f.store), { limit: 6 }))).toMatchObject({
      code: 'AI_TOKENS_LIMIT_EXCEEDED'
    })
    expect(await refusal(listPrices(context(f.store), null))).toMatchObject({
      details: { argument: 'params' }
    })
    expect(f.methods.listPricesAt).not.toHaveBeenCalled()
  })

  /** A store without the method is refused by name; no other pricing method answers in its place. */
  it('is refused for a store without the method', async () => {
    const f = fake(true)
    expect(await refusal(listPrices(context(f.store), {}))).toMatchObject({
      code: 'AI_TOKENS_NOT_SUPPORTED',
      details: { method: 'listPricesAt' }
    })
    expect(f.writes()).toBe(0)
  })

  /** A failure of the store reaches the caller as a typed refusal that shows nothing of the failure. */
  it('turns a failure of the store into a typed refusal', async () => {
    const f = fake()
    f.methods.listPricesAt?.mockRejectedValue(new Error('password=hunter2'))
    const refused = await refusal(listPrices(context(f.store), {}))
    expect(refused).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'failed' }
    })
    expect(JSON.stringify(refused)).not.toContain('hunter2')
  })
})

describe('a row the views cannot map', () => {
  /** A malformed store row is a store failure, never a raw TypeError that carries the driver's text. */
  it('is answered as unavailable, without the text of the failure', async () => {
    const f = fake(false, [{} as PriceVersion])
    const error = await refusal(listPrices(context(f.store), {}))
    expect(error).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'failed' }
    })
  })
})

/** A store whose `listPricesAt` pages by the key the way the Prisma store does: the rows after the cursor, in key order, at most `limit`. */
function keyed(rows: PriceVersion[]): Fake {
  const key = (row: PriceVersion): string[] => [
    row.provider,
    row.model,
    row.operation,
    row.serviceTier,
    row.effectiveFrom.toISOString(),
    row.id
  ]
  const order = (a: string[], b: string[]): number => {
    for (let i = 0; i < a.length; i += 1) {
      const x = a[i] ?? ''
      const y = b[i] ?? ''
      if (x !== y) return x < y ? -1 : 1
    }
    return 0
  }
  const sorted = [...rows].sort((a, b) => order(key(a), key(b)))
  const methods: Record<string, jest.Mock> = {
    listPricesAt: jest.fn((query: { limit: number; after?: PriceVersion }) => {
      const after = query.after === undefined ? undefined : key(query.after)
      const rest = after === undefined ? sorted : sorted.filter((r) => order(key(r), after) > 0)
      return Promise.resolve(rest.slice(0, query.limit))
    })
  }
  return { store: { ...makeFullStore(), ...methods }, methods, writes: () => 0 }
}

/** Every id a walk of `listPrices` lists, one row to a page. */
async function walk(f: Fake): Promise<string[]> {
  const ids: string[] = []
  let cursor: string | null = null
  for (let page = 0; page < 20; page += 1) {
    const got = await listPrices(
      context(f.store),
      cursor === null ? { limit: 1 } : { limit: 1, cursor }
    )
    ids.push(...got.items.map((item) => item.id))
    if (got.nextCursor === null) return ids
    cursor = got.nextCursor
  }
  throw new Error('a walk that never ends')
}

describe('listPrices over rows a host stored with a value of its own', () => {
  /** Invariant: a row the host stored with a tier or an operation outside the enums is listed once, and the rows after it are not lost. */
  it.each([
    ['tier', { serviceTier: 'priority-beta' }],
    ['operation', { operation: 'dance' }]
  ])('walks every row once with an off-enum %s', async (_name, over) => {
    const f = keyed([
      price('p1'),
      price('p2', { model: 'm2', ...(over as Partial<PriceVersion>) }),
      price('p3', { model: 'm3' }),
      price('p4', { model: 'm4', ...(over as Partial<PriceVersion>) })
    ])
    expect(await walk(f)).toEqual(['p1', 'p2', 'p3', 'p4'])
  })

  /** Invariant: the view shows the value the host stored. */
  it('lists the stored value of the tier and of the operation', async () => {
    const f = keyed([price('p1', { serviceTier: 'priority-beta', operation: 'dance' } as never)])
    const page = await listPrices(context(f.store), {})
    expect(page.items[0]).toMatchObject({ serviceTier: 'priority-beta', operation: 'dance' })
  })

  /** Invariant: a hand-made cursor with a NUL or an oversized value in any of the four text fields is refused naming `cursor`. */
  it.each([0, 1, 2, 3])('refuses a NUL and an oversized value in field %i', async (index) => {
    const f = keyed([price('p1'), price('p2', { model: 'm2' })])
    const first = await listPrices(context(f.store), { limit: 1 })
    const id = queryId({ read: 'prices', includeScheduled: false })
    const position = [...decodeCursor(first.nextCursor, id)]
    const forged = (value: string): string => {
      const made = [...position]
      made[index] = value
      return Buffer.from(JSON.stringify({ v: 1, q: id, k: made }), 'utf8').toString('base64url')
    }
    for (const cursor of [forged(`${position[index] ?? ''}\u0000`), forged('x'.repeat(5000))]) {
      expect(await refusal(listPrices(context(f.store), { limit: 1, cursor }))).toMatchObject({
        code: 'AI_TOKENS_INVALID_QUERY',
        details: { argument: 'cursor' }
      })
    }
  })
})
