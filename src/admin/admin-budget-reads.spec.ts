/**
 * @fileoverview The budget reads of the admin service: the view of a budget and the window it is in, how a page is cut and resumed, how a
 * cursor is tied to the read, what a store without a method gets, that a read never writes (a window that rolled over included), and that a
 * budget of another tenant is never shown.
 * @layer test
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { Budget, IAiTokensStore, ResolvedAiTokensOptions } from '@bymax-one/nest-ai-tokens'
import { makeFullStore } from '../../test/fakes/full-store'
import { getBudget, listBudgets } from './admin-budget-reads'
import { decodeCursor, encodeCursor, queryId } from './admin-cursor'
import { resolveAdminOptions } from './admin-options'
import type { AdminReadContext } from './admin-reads-common'

/** The names of every budget store method that writes. */
const WRITES = [
  'upsert',
  'remove',
  'conditionalConsume',
  'adjustWindow',
  'consumeWindowOnce',
  'adjustWindowOnce',
  'commitReference',
  'dropReference',
  'setWindowStart'
] as const

/** The instant every read is judged at: a Wednesday. */
const NOW = new Date('2026-03-18T10:30:00.000Z')

/** The fake store plus the number of write calls it received. */
interface Fake {
  readonly store: IAiTokensStore
  readonly methods: Record<string, jest.Mock>
  writes: () => number
}

/** One budget with the fields a view shows, and anything the budget overrides. */
function budget(id: string, over: Partial<Budget> = {}): Budget {
  return {
    id,
    tenantId: 't1',
    scope: { type: 'user', id: 'u1' },
    limitNanoUsd: 10_000_000_000n,
    window: 'day',
    softThresholds: [0.5, 0.8],
    policy: 'block',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...over
  }
}

/** A budget with no cap on any dimension. */
function uncapped(): Budget {
  const { limitNanoUsd: _cap, ...rest } = budget('b1', { window: 'total' })
  return rest
}

/** A store with every budget read method, which counts every write; `without` leaves methods out, `over` replaces them. */
function fake(without: readonly string[] = [], over: Record<string, jest.Mock> = {}): Fake {
  const methods: Record<string, jest.Mock> = {
    listByTenant: jest.fn(() => Promise.resolve([budget('b1'), budget('b2')])),
    findBudgetById: jest.fn(() => Promise.resolve(budget('b1'))),
    getWindow: jest.fn(() =>
      Promise.resolve({ spentNanoUsd: 4_000_000_000n, spentTokens: 120, spentCount: 3 })
    ),
    ...over
  }
  const kept = Object.fromEntries(
    Object.entries(methods).filter(([name]) => !without.includes(name))
  )
  const writes: Record<string, jest.Mock> = {}
  for (const name of WRITES) writes[name] = jest.fn(() => Promise.reject(new Error('a read wrote')))
  // The full store minus the three optional budget reads, which are put back only when `without` keeps them.
  const { findBudgetById: _find, getWindow: _window, ...rest } = makeFullStore()
  const remaining: IAiTokensStore = {
    ...rest,
    ...writes,
    ...(without.includes('listByTenant') || methods.listByTenant === undefined
      ? {}
      : { listByTenant: methods.listByTenant }),
    ...(without.includes('findBudgetById') || methods.findBudgetById === undefined
      ? {}
      : { findBudgetById: methods.findBudgetById }),
    ...(without.includes('getWindow') || methods.getWindow === undefined
      ? {}
      : { getWindow: methods.getWindow })
  }
  return {
    store: remaining,
    methods: kept,
    writes: () => WRITES.reduce((sum, name) => sum + (writes[name]?.mock.calls.length ?? 0), 0)
  }
}

/** The context of a read over `store`, with budgets and wallets on or off. */
function context(store: IAiTokensStore, isEnabled = true, hasWallets = true): AdminReadContext {
  const wallets: ResolvedAiTokensOptions['wallets'] = hasWallets
    ? {
        enabled: true,
        creditRateNanoUsd: 1_000_000n,
        overdraftNanoUsd: 0n,
        burnOrder: 'expiry'
      }
    : { enabled: false }
  const budgets = (
    isEnabled
      ? { enabled: true, defaultPolicy: 'block', alertThresholds: [], failClosed: true }
      : { enabled: false }
  ) as ResolvedAiTokensOptions['budgets']
  return {
    store,
    wallets,
    budgets,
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
    const body = (error as AiTokensException).getResponse() as {
      error: { code: string; details: unknown }
    }
    return body.error
  }
  throw new Error('expected a refusal')
}

/** The argument `position` of call `call` of the fake's method `name`. */
function argOf(f: Fake, name: string, call: number, position: number): unknown {
  const calls = f.methods[name]?.mock.calls as unknown[][] | undefined
  return calls?.[call]?.[position]
}

describe('listBudgets', () => {
  /** A page shows the cap, the spend of the window it is in, the credits of both, the used share and the thresholds it passed. */
  it('returns the view of each budget with the status of its current window', async () => {
    const f = fake()
    const page = await listBudgets(context(f.store), { tenantId: 't1' })
    expect(page.nextCursor).toBeNull()
    expect(page.items[0]).toEqual({
      id: 'b1',
      scope: { type: 'user', id: 'u1' },
      features: [],
      limit: { nanoUsd: '10000000000', credits: '10000.000000', tokens: null, count: null },
      window: 'day',
      anchorAt: null,
      expiresAt: null,
      softThresholds: [0.5, 0.8],
      policy: 'block',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: {
        windowStart: '2026-03-18T00:00:00.000Z',
        resetsAt: '2026-03-19T00:00:00.000Z',
        spent: { nanoUsd: '4000000000', credits: '4000.000000', tokens: 120, count: 3 },
        usedFraction: 0.4,
        crossedThresholds: []
      }
    })
    expect(f.writes()).toBe(0)
  })

  /** A budget that has used 0.6 of its cap has passed the 0.5 threshold and not the 0.8 one, whatever order they were written in. */
  it('lists the thresholds at or below the used share, ascending', async () => {
    const f = fake([], {
      listByTenant: jest.fn(() =>
        Promise.resolve([budget('b1', { softThresholds: [0.8, 0.6, 0.5] })])
      ),
      getWindow: jest.fn(() =>
        Promise.resolve({ spentNanoUsd: 6_000_000_000n, spentTokens: 0, spentCount: 0 })
      )
    })
    const page = await listBudgets(context(f.store), { tenantId: 't1' })
    expect(page.items[0]?.status.crossedThresholds).toEqual([0.5, 0.6])
    expect(page.items[0]?.softThresholds).toEqual([0.8, 0.6, 0.5])
  })

  /** A window with no row has spent nothing, and every dimension of the cap is shown, `0` included. */
  it('shows zero spend for a window with no row, and every capped dimension', async () => {
    const f = fake([], {
      listByTenant: jest.fn(() =>
        Promise.resolve([
          budget('b1', {
            limitNanoUsd: 0n,
            limitTokens: 1000,
            limitCount: 0,
            features: ['chat'],
            window: { customSeconds: 3600 },
            anchorAt: new Date('2026-03-01T00:00:00.000Z'),
            expiresAt: new Date('2026-12-01T00:00:00.000Z'),
            scope: { type: 'tenant', id: 't1' }
          })
        ])
      ),
      getWindow: jest.fn(() => Promise.resolve(null))
    })
    const [view] = (await listBudgets(context(f.store), { tenantId: 't1' })).items
    expect(view).toMatchObject({
      features: ['chat'],
      limit: { nanoUsd: '0', credits: '0.000000', tokens: 1000, count: 0 },
      window: { customSeconds: 3600 },
      anchorAt: '2026-03-01T00:00:00.000Z',
      expiresAt: '2026-12-01T00:00:00.000Z',
      status: { spent: { nanoUsd: '0', credits: '0.000000', tokens: 0, count: 0 } }
    })
  })

  /** A budget with no cap at all has no limits and no used share. */
  it('shows no limit for a dimension that has none', async () => {
    const f = fake([], {
      listByTenant: jest.fn(() => Promise.resolve([uncapped()]))
    })
    const [view] = (await listBudgets(context(f.store), { tenantId: 't1' })).items
    expect(view?.limit).toEqual({ nanoUsd: null, credits: null, tokens: null, count: null })
    expect(view?.status).toMatchObject({ resetsAt: null, usedFraction: 0 })
  })

  /** Without wallets no rate defines a credit, so every credits figure is null and the nano-USD figure stays. */
  it('shows no credits while wallets are off', async () => {
    const f = fake()
    const [view] = (await listBudgets(context(f.store, true, false), { tenantId: 't1' })).items
    expect(view?.limit).toMatchObject({ nanoUsd: '10000000000', credits: null })
    expect(view?.status.spent).toMatchObject({ nanoUsd: '4000000000', credits: null })
  })

  /** A view is a copy: editing it changes neither the store's row nor a later answer. */
  it('hands out views that share nothing with the store rows', async () => {
    const row = budget('b1', { features: ['chat'], softThresholds: [0.5] })
    const f = fake([], { listByTenant: jest.fn(() => Promise.resolve([row])) })
    const [view] = (await listBudgets(context(f.store), { tenantId: 't1' })).items
    ;(view?.features as string[]).push('x')
    ;(view?.softThresholds as number[]).push(2)
    expect(row.features).toEqual(['chat'])
    expect(row.softThresholds).toEqual([0.5])
  })

  /** A budget whose day ended since the last write is judged in today's window and no write moves it. */
  it('asks for the window the clock is in, and never moves one that rolled over', async () => {
    const f = fake([], {
      getWindow: jest.fn((_id: string, start: Date) =>
        Promise.resolve(
          start.toISOString() === '2026-03-17T00:00:00.000Z'
            ? { spentNanoUsd: 9_000_000_000n, spentTokens: 1, spentCount: 1 }
            : null
        )
      )
    })
    const page = await listBudgets(context(f.store), { tenantId: 't1' })
    expect(argOf(f, 'getWindow', 0, 1)).toEqual(new Date('2026-03-18T00:00:00.000Z'))
    expect(page.items[0]?.status).toMatchObject({
      windowStart: '2026-03-18T00:00:00.000Z',
      spent: { nanoUsd: '0' },
      usedFraction: 0
    })
    expect(f.writes()).toBe(0)
  })

  /** The store gets the tenant, the filters, the clock's instant and one row more than the page; unset filters are not sent. */
  it('asks the store for the tenant, the filters and one row more than the page', async () => {
    const f = fake()
    await listBudgets(context(f.store), {
      tenantId: 't1',
      scopeType: 'team',
      scopeId: 'tm1',
      feature: 'chat',
      includeExpired: true,
      limit: 3
    })
    expect(argOf(f, 'listByTenant', 0, 0)).toEqual({
      tenantId: 't1',
      scopeType: 'team',
      scopeId: 'tm1',
      feature: 'chat',
      includeExpired: true,
      now: NOW,
      limit: 4
    })
    await listBudgets(context(f.store), { tenantId: 't1' })
    expect(argOf(f, 'listByTenant', 1, 0)).toEqual({
      tenantId: 't1',
      includeExpired: false,
      now: NOW,
      limit: 3
    })
  })

  /** The read judges at the system clock when the context has none. */
  it('uses the system clock when the context has none', async () => {
    const f = fake()
    const { now: _now, ...bare } = context(f.store)
    const before = Date.now()
    await listBudgets(bare, { tenantId: 't1' })
    const asked = argOf(f, 'listByTenant', 0, 0) as { now: Date }
    expect(asked.now.getTime()).toBeGreaterThanOrEqual(before)
    expect(asked.now.getTime()).toBeLessThanOrEqual(Date.now())
  })

  /** The core does not trust the store to drop expired budgets: a row at or past its end is left out unless `includeExpired`, and the cursor still follows the store's last row. */
  it('drops an expired budget the store still returned, unless expired ones are asked for', async () => {
    const rows = [
      budget('b1', { expiresAt: new Date(NOW) }),
      budget('b2', { expiresAt: new Date(NOW.getTime() + 1) }),
      budget('b3')
    ]
    const f = fake([], { listByTenant: jest.fn(() => Promise.resolve(rows)) })
    const page = await listBudgets(context(f.store), { tenantId: 't1', limit: 2 })
    expect(page.items.map((item) => item.id)).toEqual(['b2'])
    expect(page.nextCursor).not.toBeNull()
    const all = await listBudgets(context(f.store), {
      tenantId: 't1',
      limit: 3,
      includeExpired: true
    })
    expect(all.items.map((item) => item.id)).toEqual(['b1', 'b2', 'b3'])
  })

  /** The filter runs after the store's page: a page of expired rows gives no items and still a cursor to the next one. */
  it('answers no items and a cursor when every row of the store page is expired', async () => {
    const rows = [
      budget('b1', { expiresAt: new Date(NOW.getTime() - 1000) }),
      budget('b2', { expiresAt: new Date(NOW.getTime() - 1000) }),
      budget('b3')
    ]
    const f = fake([], { listByTenant: jest.fn(() => Promise.resolve(rows)) })
    const page = await listBudgets(context(f.store), { tenantId: 't1', limit: 2 })
    expect(page.items).toEqual([])
    expect(page.nextCursor).not.toBeNull()
  })

  /** A spare row means a next page, whose cursor resumes after the last budget shown; a page that ends the listing has none. */
  it('cuts a page, hands out a cursor and resumes after the last budget shown', async () => {
    const created = new Date('2026-01-02T00:00:00.000Z')
    const f = fake([], {
      listByTenant: jest.fn(() =>
        Promise.resolve([budget('b1'), budget('b2', { createdAt: created }), budget('b3')])
      )
    })
    const page = await listBudgets(context(f.store), { tenantId: 't1', limit: 2 })
    expect(page.items.map((item) => item.id)).toEqual(['b1', 'b2'])
    const id = queryId({ read: 'budgets', tenantId: 't1', includeExpired: false })
    expect(page.nextCursor).toBe(encodeCursor(id, [created.toISOString(), 'b2']))
    await listBudgets(context(f.store), { tenantId: 't1', limit: 2, cursor: page.nextCursor })
    expect(argOf(f, 'listByTenant', 1, 0)).toMatchObject({
      after: { createdAt: created, id: 'b2' }
    })
    const exact = await listBudgets(context(f.store), { tenantId: 't1', limit: 3 })
    expect(exact.nextCursor).toBeNull()
  })

  /** A cursor made for one filter, one tenant or another read is refused, and so is one that is not a position of this listing. */
  it('refuses a cursor of another read and a cursor that is malformed', async () => {
    const f = fake()
    const id = queryId({ read: 'budgets', tenantId: 't1', includeExpired: false })
    const bad: unknown[] = [
      encodeCursor(id, ['2026-01-01T00:00:00.000Z']),
      encodeCursor(id, ['2026-01-01T00:00:00.000Z', 'b', 'c']),
      encodeCursor(id, ['yesterday', 'b']),
      encodeCursor(id, ['2026-01-01', 'b']),
      encodeCursor(queryId({ read: 'budgets', tenantId: 't2', includeExpired: false }), [
        '2026-01-01T00:00:00.000Z',
        'b'
      ]),
      encodeCursor(queryId({ read: 'budgets', tenantId: 't1', includeExpired: true }), [
        '2026-01-01T00:00:00.000Z',
        'b'
      ]),
      'garbage',
      42
    ]
    for (const cursor of bad) {
      expect(
        await refusal(listBudgets(context(f.store), { tenantId: 't1', cursor }))
      ).toMatchObject({
        code: 'AI_TOKENS_INVALID_QUERY',
        details: { argument: 'cursor' }
      })
    }
    expect(f.methods.listByTenant).not.toHaveBeenCalled()
  })

  /** A cursor holds a position the next call can decode: its two values are the creation instant and the id. */
  it('writes a position that decodes to the creation instant and the id', async () => {
    const f = fake([], {
      listByTenant: jest.fn(() => Promise.resolve([budget('b1'), budget('b2')]))
    })
    const page = await listBudgets(context(f.store), { tenantId: 't1', limit: 1 })
    const id = queryId({ read: 'budgets', tenantId: 't1', includeExpired: false })
    expect(decodeCursor(page.nextCursor, id)).toEqual(['2026-01-01T00:00:00.000Z', 'b1'])
  })

  /** Every argument is checked before the store is touched, and each refusal names its argument. */
  it('refuses a bad argument before it calls the store', async () => {
    const f = fake()
    const cases: [Record<string, unknown>, string][] = [
      [{}, 'tenantId'],
      [{ tenantId: '' }, 'tenantId'],
      [{ tenantId: 't1', scopeType: 'org' }, 'scopeType'],
      [{ tenantId: 't1', scopeId: '' }, 'scopeId'],
      [{ tenantId: 't1', feature: 7 }, 'feature'],
      [{ tenantId: 't1', includeExpired: 'yes' }, 'includeExpired'],
      [{ tenantId: 't1', limit: 0 }, 'limit'],
      [{ tenantId: 't1', signal: 'stop' }, 'signal']
    ]
    for (const [args, argument] of cases) {
      expect(await refusal(listBudgets(context(f.store), args))).toMatchObject({
        code: 'AI_TOKENS_INVALID_QUERY',
        details: { argument }
      })
    }
    expect(
      await refusal(listBudgets(context(f.store), { tenantId: 't1', limit: 6 }))
    ).toMatchObject({
      code: 'AI_TOKENS_LIMIT_EXCEEDED'
    })
    expect(await refusal(listBudgets(context(f.store), null))).toMatchObject({
      details: { argument: 'params' }
    })
    expect(f.methods.listByTenant).not.toHaveBeenCalled()
  })

  /** A module with no budgets refuses the read before it looks at the arguments. */
  it('is refused when budgets are off', async () => {
    const f = fake()
    expect(await refusal(listBudgets(context(f.store, false), {}))).toMatchObject({
      code: 'AI_TOKENS_FEATURE_DISABLED',
      details: { feature: 'budgets' }
    })
    const { budgets: _budgets, ...without } = context(f.store)
    expect(await refusal(listBudgets(without, { tenantId: 't1' }))).toMatchObject({
      code: 'AI_TOKENS_FEATURE_DISABLED'
    })
  })

  /** A store that lacks either method is refused by name, and no other method answers in its place. */
  it('is refused for a store without a method it needs, and calls nothing else', async () => {
    for (const method of ['listByTenant', 'getWindow']) {
      const f = fake([method])
      expect(await refusal(listBudgets(context(f.store), { tenantId: 't1' }))).toMatchObject({
        code: 'AI_TOKENS_NOT_SUPPORTED',
        details: { method }
      })
      expect(f.writes()).toBe(0)
    }
    const f = fake(['listByTenant'])
    await refusal(listBudgets(context(f.store), { tenantId: 't1' }))
    expect(f.methods.getWindow).not.toHaveBeenCalled()
    expect(f.methods.findBudgetById).not.toHaveBeenCalled()
  })

  /** A row of another tenant is a store that does not keep its tenants apart: nothing of the page is shown. */
  it('refuses a page that holds a budget of another tenant', async () => {
    const f = fake([], {
      listByTenant: jest.fn(() => Promise.resolve([budget('b1'), budget('b2', { tenantId: 't2' })]))
    })
    expect(await refusal(listBudgets(context(f.store), { tenantId: 't1' }))).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'foreign' }
    })
    expect(f.methods.getWindow).not.toHaveBeenCalled()
  })

  /** A failure of the store, of its window read included, reaches the caller as a typed refusal that shows nothing of the failure. */
  it('turns a failure of the store into a typed refusal', async () => {
    for (const method of ['listByTenant', 'getWindow']) {
      const f = fake([], { [method]: jest.fn(() => Promise.reject(new Error('password=hunter2'))) })
      const refused = await refusal(listBudgets(context(f.store), { tenantId: 't1' }))
      expect(refused).toMatchObject({
        code: 'AI_TOKENS_STORE_UNAVAILABLE',
        details: { reason: 'failed' }
      })
      expect(JSON.stringify(refused)).not.toContain('hunter2')
    }
  })
})

describe('getBudget', () => {
  /** A budget is found by the tenant and the id together, and shown as a listing shows it. */
  it('returns the view of one budget and asks the store with the tenant and the id', async () => {
    const f = fake()
    const view = await getBudget(context(f.store), { tenantId: 't1', budgetId: 'b1' })
    const [listed] = (await listBudgets(context(f.store), { tenantId: 't1' })).items
    expect(view).toEqual(listed)
    expect(argOf(f, 'findBudgetById', 0, 0)).toEqual({ tenantId: 't1', id: 'b1' })
    expect(f.writes()).toBe(0)
  })

  /** An id that the tenant does not own, another tenant's included, answers `null`, and no window is read for it. */
  it('answers null for an id the tenant does not own', async () => {
    const f = fake([], { findBudgetById: jest.fn(() => Promise.resolve(null)) })
    expect(await getBudget(context(f.store), { tenantId: 't1', budgetId: 'of-t2' })).toBeNull()
    expect(argOf(f, 'findBudgetById', 0, 0)).toEqual({ tenantId: 't1', id: 'of-t2' })
    expect(f.methods.getWindow).not.toHaveBeenCalled()
  })

  /** A store that answers a budget of another tenant, or another id than asked, is refused and its budget is not shown. */
  it('refuses a budget of another tenant and a budget of another id', async () => {
    const foreign = fake([], {
      findBudgetById: jest.fn(() => Promise.resolve(budget('b1', { tenantId: 't2' })))
    })
    expect(
      await refusal(getBudget(context(foreign.store), { tenantId: 't1', budgetId: 'b1' }))
    ).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'foreign' }
    })
    const other = fake([], { findBudgetById: jest.fn(() => Promise.resolve(budget('b9'))) })
    expect(
      await refusal(getBudget(context(other.store), { tenantId: 't1', budgetId: 'b1' }))
    ).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'failed' }
    })
    expect(foreign.methods.getWindow).not.toHaveBeenCalled()
    expect(other.methods.getWindow).not.toHaveBeenCalled()
  })

  /** A window that rolled over since the last write is judged at the clock's window, and nothing writes, a rotation included. */
  it('never rotates a window that rolled over', async () => {
    const f = fake([], { getWindow: jest.fn(() => Promise.resolve(null)) })
    const view = await getBudget(context(f.store), { tenantId: 't1', budgetId: 'b1' })
    expect(view?.status.windowStart).toBe('2026-03-18T00:00:00.000Z')
    expect(view?.status.spent.nanoUsd).toBe('0')
    expect(f.writes()).toBe(0)
  })

  /** Arguments, the disabled feature, a missing method and a failing store are refused as for the listing. */
  it('is refused for a bad argument, budgets off, a missing method and a failing store', async () => {
    const f = fake()
    for (const [args, argument] of [
      [{ budgetId: 'b1' }, 'tenantId'],
      [{ tenantId: 't1' }, 'budgetId'],
      [{ tenantId: 't1', budgetId: 'b\u0000' }, 'budgetId'],
      [{ tenantId: 't1', budgetId: 'b1', signal: 1 }, 'signal']
    ] as const) {
      expect(await refusal(getBudget(context(f.store), args))).toMatchObject({
        code: 'AI_TOKENS_INVALID_QUERY',
        details: { argument }
      })
    }
    expect(f.methods.findBudgetById).not.toHaveBeenCalled()
    expect(await refusal(getBudget(context(f.store, false), {}))).toMatchObject({
      code: 'AI_TOKENS_FEATURE_DISABLED'
    })
    for (const method of ['findBudgetById', 'getWindow']) {
      const missing = fake([method])
      expect(
        await refusal(getBudget(context(missing.store), { tenantId: 't1', budgetId: 'b1' }))
      ).toMatchObject({ code: 'AI_TOKENS_NOT_SUPPORTED', details: { method } })
    }
    const failing = fake([], { findBudgetById: jest.fn(() => Promise.reject(new Error('boom'))) })
    expect(
      await refusal(getBudget(context(failing.store), { tenantId: 't1', budgetId: 'b1' }))
    ).toMatchObject({ code: 'AI_TOKENS_STORE_UNAVAILABLE', details: { reason: 'failed' } })
  })
})

describe('a read that is stopped asks the store for nothing more', () => {
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

  /** An abort while the first window is read ends the loop: the later budgets of the page are not asked for. */
  it('asks for no more windows of a page once the caller aborted', async () => {
    const controller = new AbortController()
    const getWindow = jest.fn(() => {
      controller.abort()
      return Promise.resolve({ spentNanoUsd: 0n, spentTokens: 0, spentCount: 0 })
    })
    const f = fake([], { getWindow })
    const error = await refusal(
      listBudgets(context(f.store), { tenantId: 't1', signal: controller.signal })
    )
    await settle()
    expect(error.code).toBe('AI_TOKENS_STORE_UNAVAILABLE')
    expect(getWindow).toHaveBeenCalledTimes(1)
  })

  /** An abort while the budget is looked up ends the read before its window is asked for. */
  it('does not ask for the window of a budget once the caller aborted', async () => {
    const controller = new AbortController()
    const findBudgetById = jest.fn(() => {
      controller.abort()
      return Promise.resolve(budget('b1'))
    })
    const f = fake([], { findBudgetById })
    const error = await refusal(
      getBudget(context(f.store), { tenantId: 't1', budgetId: 'b1', signal: controller.signal })
    )
    await settle()
    expect(error.code).toBe('AI_TOKENS_STORE_UNAVAILABLE')
    expect(f.methods.getWindow).not.toHaveBeenCalled()
  })
})
