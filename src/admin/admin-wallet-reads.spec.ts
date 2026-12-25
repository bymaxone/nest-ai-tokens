/**
 * @fileoverview The wallet reads of the admin service: what each returns, how a page is cut and resumed, how a cursor is tied to the read and
 * the tenant that made it, what a store without an optional method gets, that a read never writes, and how a failure of the store reaches a
 * caller.
 * @layer test
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type {
  IAiTokensStore,
  ResolvedAiTokensOptions,
  WalletEntry,
  WalletEntryWithUsage,
  WalletOverviewRow
} from '@bymax-one/nest-ai-tokens'
import { makeFullStore } from '../../test/fakes/full-store'
import { encodeCursor, queryId } from './admin-cursor'
import { resolveAdminOptions } from './admin-options'
import type { AdminReadContext } from './admin-reads-common'
import { listWalletEntries, listWallets, listWalletsAcrossTenants } from './admin-wallet-reads'
import { getWalletSummary } from './admin-wallet-summary'
import { isSystemGenerated } from './admin-wallet-views'

/** The names of every store method that writes. */
const WRITES = [
  'appendEntry',
  'conditionalDebit',
  'openGrants',
  'refundToSource',
  'reconcile',
  'createWallet'
] as const

/** The fake store plus the number of write calls it received. */
interface Fake {
  readonly store: IAiTokensStore
  readonly methods: Record<string, jest.Mock>
  writes: () => number
}

/** One wallet entry, with the fields a row needs and anything the row overrides. */
function entry(id: string, over: Partial<WalletEntry> = {}): WalletEntry {
  return {
    id,
    walletId: 'w1',
    type: 'grant',
    amountNanoUsd: 5_000_000_000n,
    priority: 0,
    effectiveAt: new Date('2026-01-01T00:00:00.000Z'),
    idempotencyKey: `key-${id}`,
    createdAt: new Date('2026-01-02T00:00:00.000Z'),
    seq: 7n,
    ...over
  }
}

/** One row of an entries page. */
function row(id: string, over: Partial<WalletEntry> = {}): WalletEntryWithUsage {
  return { entry: entry(id, over), usage: null }
}

/** A row of an entry written before the sequence existed: it has no `seq`. */
function unsequenced(id: string): WalletEntryWithUsage {
  const { seq: _seq, ...rest } = entry(id)
  return { entry: rest, usage: null }
}

/** One row of a wallets page. */
function wallet(tenantId: string, ownerId: string): WalletOverviewRow {
  return {
    tenantId,
    ownerType: 'user',
    ownerId,
    balanceNanoUsd: 1_500_000_000n,
    heldNanoUsd: 500_000_000n,
    nextExpiresAt: new Date('2026-03-01T00:00:00.000Z'),
    lastMovementAt: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z')
  }
}

/** A store with every optional read method, which counts every write; `without` leaves methods out, `over` replaces them. */
function fake(without: readonly string[] = [], over: Record<string, jest.Mock> = {}): Fake {
  const methods: Record<string, jest.Mock> = {
    getWallet: jest.fn(() =>
      Promise.resolve({
        id: 'w1',
        tenantId: 't1',
        ownerType: 'user',
        ownerId: 'u1',
        balanceNanoUsd: 2_000_000_000n,
        createdAt: new Date(0),
        updatedAt: new Date(0)
      })
    ),
    listEntries: jest.fn(() =>
      Promise.resolve({
        entries: [entry('last', { createdAt: new Date('2026-02-02T00:00:00.000Z') })]
      })
    ),
    listEntriesAfter: jest.fn(() => Promise.resolve([row('a'), row('b')])),
    listWallets: jest.fn(() => Promise.resolve([wallet('t1', 'u1'), wallet('t1', 'u2')])),
    heldFor: jest.fn(() => Promise.resolve({ nanoUsd: 250_000_000n, count: 2 })),
    balanceBreakdown: jest.fn(() => Promise.resolve({ buckets: [] })),
    summarize: jest.fn(() => Promise.resolve([])),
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

/** The argument `position` of call `call` of the fake's method `name`. */
function argOf(f: Fake, name: string, call: number, position: number): unknown {
  const calls = f.methods[name]?.mock.calls as unknown[][] | undefined
  return calls?.[call]?.[position]
}

/** The context of a read over `store`, with wallets on or off. */
const CLOCK = '2026-06-15T00:00:00.000Z'

function context(store: IAiTokensStore, isEnabled = true): AdminReadContext {
  const wallets: ResolvedAiTokensOptions['wallets'] = isEnabled
    ? {
        enabled: true,
        creditRateNanoUsd: 1_000_000n,
        overdraftNanoUsd: 300_000_000n,
        burnOrder: 'expiry'
      }
    : { enabled: false }
  return {
    store,
    wallets,
    now: () => new Date(CLOCK),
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

/** The arguments of an entries read of one owner. */
function entriesArgs(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { tenantId: 't1', owner: { type: 'user', id: 'u1' }, ...over }
}

describe('listWalletEntries', () => {
  /** A page shows each entry with both money forms, a null usage and no key; with spare rows it carries a cursor. */
  it('returns the views of a page and a cursor when more rows follow', async () => {
    const f = fake([], {
      listEntriesAfter: jest.fn(() => Promise.resolve([row('a'), row('b'), row('c')]))
    })
    const page = await listWalletEntries(context(f.store), entriesArgs({ limit: 2 }))
    expect(page.items.map((item) => item.id)).toEqual(['a', 'b'])
    expect(page.items[0]).toMatchObject({
      kind: 'grant',
      amountNanoUsd: '5000000000',
      amountCredits: '5000.000000',
      balanceAfterNanoUsd: null,
      usage: null,
      isSystemGenerated: false
    })
    expect(JSON.stringify(page)).not.toContain('key-a')
    expect(page.nextCursor).not.toBeNull()
    expect(f.methods.listEntriesAfter).toHaveBeenCalledWith(
      { tenantId: 't1', ownerType: 'user', ownerId: 'u1' },
      { order: 'desc', limit: 3 }
    )
  })

  /** An entry that carries the balance after it shows it in both forms. */
  it('shows the balance after an entry when the store wrote it', async () => {
    const f = fake([], {
      listEntriesAfter: jest.fn(() =>
        Promise.resolve([row('a', { balanceAfterNanoUsd: 2_500_000_000n })])
      )
    })
    const page = await listWalletEntries(context(f.store), entriesArgs())
    expect(page.items[0]).toMatchObject({
      balanceAfterNanoUsd: '2500000000',
      balanceAfterCredits: '2500.000000'
    })
  })

  /** The last page has no cursor, and a cursor resumes after exactly the position it was made at. */
  it('gives no cursor on the last page and resumes after the cursor position', async () => {
    const f = fake([], {
      listEntriesAfter: jest
        .fn()
        .mockResolvedValueOnce([row('a'), unsequenced('b'), row('c')])
        .mockResolvedValueOnce([row('c')])
    })
    const first = await listWalletEntries(context(f.store), entriesArgs({ limit: 2 }))
    const second = await listWalletEntries(
      context(f.store),
      entriesArgs({ limit: 2, cursor: first.nextCursor })
    )
    expect(second.nextCursor).toBeNull()
    const query = argOf(f, 'listEntriesAfter', 1, 1) as { after: unknown }
    expect(query.after).toEqual({
      seq: null,
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
      id: 'b'
    })
  })

  /** A cursor made after a sequenced entry resumes after that entry's sequence number. */
  it('resumes after a sequenced entry with its sequence number', async () => {
    const f = fake([], {
      listEntriesAfter: jest
        .fn()
        .mockResolvedValueOnce([row('a'), row('b'), row('c')])
        .mockResolvedValueOnce([])
    })
    const first = await listWalletEntries(context(f.store), entriesArgs({ limit: 2 }))
    await listWalletEntries(context(f.store), entriesArgs({ limit: 2, cursor: first.nextCursor }))
    const query = argOf(f, 'listEntriesAfter', 1, 1) as { after: { seq: unknown; id: string } }
    expect(query.after.id).toBe('b')
    expect(typeof query.after.seq).toBe('bigint')
  })

  /** The usage of a spend is shown field by field; the filters reach the store as given. */
  it('shows a usage join and forwards kinds, range and order', async () => {
    const usage = {
      recordId: 'r1',
      feature: 'chat',
      provider: 'openai',
      model: 'm',
      operation: 'chat',
      totalTokens: 12
    }
    const f = fake([], {
      listEntriesAfter: jest.fn(() =>
        Promise.resolve([{ entry: entry('d', { type: 'debit' }), usage }])
      )
    })
    const from = new Date('2026-01-01T00:00:00.000Z')
    const to = new Date('2026-01-31T00:00:00.000Z')
    const page = await listWalletEntries(
      context(f.store),
      entriesArgs({ kinds: ['debit'], from, to, order: 'asc' })
    )
    expect(page.items[0]?.usage).toEqual(usage)
    expect(argOf(f, 'listEntriesAfter', 0, 1)).toEqual({
      kinds: ['debit'],
      from,
      to,
      order: 'asc',
      limit: 3
    })
  })

  /** An owner with no wallet is an empty page, and nothing is written. */
  it('gives an empty page for an owner without a wallet', async () => {
    const f = fake([], { listEntriesAfter: jest.fn(() => Promise.resolve([])) })
    const page = await listWalletEntries(context(f.store), entriesArgs())
    expect(page).toEqual({ items: [], nextCursor: null })
    expect(f.writes()).toBe(0)
  })

  /** A cursor made for one tenant is refused for another, and for another owner, order or filter. */
  it('refuses a cursor of another tenant, owner, order or filter', async () => {
    const f = fake([], {
      listEntriesAfter: jest.fn(() => Promise.resolve([row('a'), row('b'), row('c')]))
    })
    const first = await listWalletEntries(context(f.store), entriesArgs({ limit: 2 }))
    const cursor = first.nextCursor
    for (const other of [
      { tenantId: 't2' },
      { owner: { type: 'user', id: 'u2' } },
      { order: 'asc' },
      { kinds: ['grant'] }
    ]) {
      const error = await refusal(
        listWalletEntries(context(f.store), entriesArgs({ cursor, ...other }))
      )
      expect(error).toMatchObject({
        code: 'AI_TOKENS_INVALID_QUERY',
        details: { argument: 'cursor' }
      })
    }
    expect(f.methods.listEntriesAfter).toHaveBeenCalledTimes(1)
  })

  /** A bad cursor shape is refused before the store is asked: wrong arity, a bad seq, a date that is not canonical. */
  it('refuses a cursor whose position is not what an entry page writes', async () => {
    const f = fake()
    const given = entriesArgs()
    const make = async (position: string[]): Promise<string> => {
      const { encodeCursor, queryId } = await import('./admin-cursor')
      return encodeCursor(
        queryId({
          read: 'walletEntries',
          tenantId: 't1',
          owner: { type: 'user', id: 'u1' },
          order: 'desc'
        }),
        position
      )
    }
    for (const position of [
      ['1', '2026-01-01T00:00:00.000Z'],
      ['-1', '2026-01-01T00:00:00.000Z', 'x'],
      ['9223372036854775808', '2026-01-01T00:00:00.000Z', 'x'],
      ['1', '2026-01-01', 'x'],
      ['1', 'nope', 'x']
    ]) {
      const error = await refusal(
        listWalletEntries(context(f.store), { ...given, cursor: await make(position) })
      )
      expect(error.code).toBe('AI_TOKENS_INVALID_QUERY')
    }
    expect(f.methods.listEntriesAfter).not.toHaveBeenCalled()
  })

  /** A store without `listEntriesAfter` is refused as unsupported, never with a TypeError and never through another method. */
  it('refuses a store without listEntriesAfter as not supported', async () => {
    const f = fake(['listEntriesAfter'])
    const error = await refusal(listWalletEntries(context(f.store), entriesArgs()))
    expect(error).toMatchObject({
      code: 'AI_TOKENS_NOT_SUPPORTED',
      details: { method: 'listEntriesAfter' }
    })
    expect(f.methods.listEntries).not.toHaveBeenCalled()
  })

  /** A module without wallets refuses every wallet read, before it looks at the arguments or the store. */
  it('refuses when wallets are off', async () => {
    const f = fake()
    const error = await refusal(listWalletEntries(context(f.store, false), 'garbage'))
    expect(error).toMatchObject({
      code: 'AI_TOKENS_FEATURE_DISABLED',
      details: { feature: 'wallets' }
    })
  })

  /** A store that throws something that is not a typed error reaches the caller as unavailable, without its message. */
  it('maps a raw store failure to unavailable', async () => {
    const f = fake([], {
      listEntriesAfter: jest.fn(() => Promise.reject(new Error('secret driver text')))
    })
    const error = await refusal(listWalletEntries(context(f.store), entriesArgs()))
    expect(error).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'failed' }
    })
  })

  /** A typed refusal of the store passes through as it is. */
  it('lets a typed store refusal through', async () => {
    const typed = new AiTokensException('AI_TOKENS_NOT_SUPPORTED', undefined, { method: 'x' })
    const f = fake([], { listEntriesAfter: jest.fn(() => Promise.reject(typed)) })
    await expect(listWalletEntries(context(f.store), entriesArgs())).rejects.toBe(typed)
  })

  /** A caller's aborted signal stops the read as unavailable. */
  it('stops at an aborted signal', async () => {
    const f = fake()
    const controller = new AbortController()
    controller.abort()
    const error = await refusal(
      listWalletEntries(context(f.store), entriesArgs({ signal: controller.signal }))
    )
    expect(error.code).toBe('AI_TOKENS_STORE_UNAVAILABLE')
  })

  /** A limit over the maximum is refused and never clamped. */
  it('refuses a limit above the maximum', async () => {
    const f = fake()
    const error = await refusal(listWalletEntries(context(f.store), entriesArgs({ limit: 6 })))
    expect(error.code).toBe('AI_TOKENS_LIMIT_EXCEEDED')
  })
})

describe('isSystemGenerated', () => {
  /** An expiry and the adjustment of a grant activation are the store's own; every other entry is a caller's. */
  it('is true for an expiry and an activation adjustment only', () => {
    expect(isSystemGenerated(entry('e', { type: 'expiry' }))).toBe(true)
    expect(
      isSystemGenerated(entry('e', { type: 'adjustment', idempotencyKey: 'activate:g1' }))
    ).toBe(true)
    expect(isSystemGenerated(entry('e', { type: 'adjustment', idempotencyKey: 'manual' }))).toBe(
      false
    )
    expect(isSystemGenerated(entry('e', { type: 'grant', idempotencyKey: 'activate:g1' }))).toBe(
      false
    )
  })
})

describe('listWallets and listWalletsAcrossTenants', () => {
  /** A tenant listing shows each wallet with both money forms and passes the tenant to the store. */
  it('lists the wallets of one tenant', async () => {
    const f = fake()
    const page = await listWallets(context(f.store), { tenantId: 't1', ownerType: 'user' })
    expect(page.items[0]).toEqual({
      tenantId: 't1',
      owner: { type: 'user', id: 'u1' },
      balanceNanoUsd: '1500000000',
      balanceCredits: '1500.000000',
      heldNanoUsd: '500000000',
      heldCredits: '500.000000',
      nextExpiresAt: '2026-03-01T00:00:00.000Z',
      lastMovementAt: null,
      createdAt: '2026-01-01T00:00:00.000Z'
    })
    expect(page.nextCursor).toBeNull()
    expect(f.methods.listWallets).toHaveBeenCalledWith({
      tenantId: 't1',
      ownerType: 'user',
      limit: 3,
      now: new Date(CLOCK)
    })
  })

  /** The across-tenants listing names no tenant to the store. */
  it('lists across tenants without a tenant', async () => {
    const f = fake()
    await listWalletsAcrossTenants(context(f.store), {})
    expect(f.methods.listWallets).toHaveBeenCalledWith({ limit: 3, now: new Date(CLOCK) })
  })

  /** A cursor of the across-tenants read resumes it, whatever tenant its position names. */
  it('resumes an across-tenants listing from its cursor', async () => {
    const f = fake([], {
      listWallets: jest
        .fn()
        .mockResolvedValueOnce([wallet('t1', 'u1'), wallet('t2', 'u1'), wallet('t3', 'u1')])
        .mockResolvedValueOnce([])
    })
    const first = await listWalletsAcrossTenants(context(f.store), { limit: 2 })
    await listWalletsAcrossTenants(context(f.store), { limit: 2, cursor: first.nextCursor })
    expect(argOf(f, 'listWallets', 1, 0)).toMatchObject({
      after: { tenantId: 't2', ownerType: 'user', ownerId: 'u1' }
    })
  })

  /** An error the admin layer throws is an instance of the class the main entry exports, also when a host promise was refused by `settled`. */
  it('throws the class of the main entry, from its own checks and from settled', async () => {
    const own = listWallets(context(fake().store), { tenantId: 't1', limit: -1 })
    await expect(own).rejects.toBeInstanceOf(AiTokensException)
    const planted = Object.assign(Promise.resolve([]), { then: () => undefined })
    const f = fake([], { listWallets: jest.fn(() => planted) })
    await expect(listWallets(context(f.store), { tenantId: 't1' })).rejects.toBeInstanceOf(
      AiTokensException
    )
  })

  /** A tenant listing refuses a store row of another tenant instead of showing it. */
  it('refuses a row of another tenant', async () => {
    const f = fake([], { listWallets: jest.fn(() => Promise.resolve([wallet('t2', 'u1')])) })
    const error = await refusal(listWallets(context(f.store), { tenantId: 't1' }))
    expect(error).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'foreign' }
    })
  })

  /** Cursors work in both reads; a cursor of tenant A is refused on tenant B. */
  it('refuses a cursor of another tenant', async () => {
    const f = fake([], {
      listWallets: jest.fn(() =>
        Promise.resolve([wallet('t1', 'u1'), wallet('t1', 'u2'), wallet('t1', 'u3')])
      )
    })
    const first = await listWallets(context(f.store), { tenantId: 't1', limit: 2 })
    expect(first.nextCursor).not.toBeNull()
    const error = await refusal(
      listWallets(context(f.store), { tenantId: 't2', limit: 2, cursor: first.nextCursor })
    )
    expect(error).toMatchObject({
      code: 'AI_TOKENS_INVALID_QUERY',
      details: { argument: 'cursor' }
    })
    const again = await listWallets(context(f.store), {
      tenantId: 't1',
      limit: 2,
      cursor: first.nextCursor
    })
    expect(again.items).toHaveLength(2)
    expect(argOf(f, 'listWallets', 1, 0)).toEqual({
      tenantId: 't1',
      limit: 3,
      now: new Date(CLOCK),
      after: { tenantId: 't1', ownerType: 'user', ownerId: 'u2' }
    })
  })

  /** A cursor is not signed, so one built by hand for this read and another tenant's position is refused. */
  it('refuses a hand-built cursor whose position names another tenant', async () => {
    const f = fake()
    const forged = encodeCursor(
      queryId({ read: 'wallets', tenantId: 't1', ownerType: undefined }),
      ['t2', 'user', 'u1']
    )
    const error = await refusal(listWallets(context(f.store), { tenantId: 't1', cursor: forged }))
    expect(error).toMatchObject({
      code: 'AI_TOKENS_INVALID_QUERY',
      details: { argument: 'cursor' }
    })
    expect(f.methods.listWallets).not.toHaveBeenCalled()
  })

  /** A cursor of the across-tenants read is refused by a single-tenant read, and the other way round. */
  it('refuses a cursor across the two reads, in both directions', async () => {
    const f = fake([], {
      listWallets: jest.fn(() =>
        Promise.resolve([wallet('t1', 'u1'), wallet('t1', 'u2'), wallet('t1', 'u3')])
      )
    })
    const single = await listWallets(context(f.store), { tenantId: 't1', limit: 2 })
    const across = await listWalletsAcrossTenants(context(f.store), { limit: 2 })
    const toAcross = await refusal(
      listWalletsAcrossTenants(context(f.store), { limit: 2, cursor: single.nextCursor })
    )
    const toSingle = await refusal(
      listWallets(context(f.store), { tenantId: 't1', limit: 2, cursor: across.nextCursor })
    )
    expect(toAcross.code).toBe('AI_TOKENS_INVALID_QUERY')
    expect(toSingle.code).toBe('AI_TOKENS_INVALID_QUERY')
    const ok = await listWalletsAcrossTenants(context(f.store), {
      limit: 2,
      cursor: across.nextCursor
    })
    expect(ok.items).toHaveLength(2)
  })

  /** A cursor whose position is not three values, or names another tenant after a forged match, is refused. */
  it('refuses a cursor with a position of the wrong shape', async () => {
    const f = fake()
    const { encodeCursor, queryId } = await import('./admin-cursor')
    const id = queryId({ read: 'wallets', tenantId: 't1' })
    const error = await refusal(
      listWallets(context(f.store), { tenantId: 't1', cursor: encodeCursor(id, ['t1', 'user']) })
    )
    expect(error.code).toBe('AI_TOKENS_INVALID_QUERY')
    expect(f.methods.listWallets).not.toHaveBeenCalled()
  })

  /** A store without `listWallets` is refused as unsupported, in both reads. */
  it('refuses a store without listWallets as not supported', async () => {
    const f = fake(['listWallets'])
    const expected = { code: 'AI_TOKENS_NOT_SUPPORTED', details: { method: 'listWallets' } }
    expect(await refusal(listWallets(context(f.store), { tenantId: 't1' }))).toMatchObject(expected)
    expect(await refusal(listWalletsAcrossTenants(context(f.store), {}))).toMatchObject(expected)
  })

  /** Both listings refuse when wallets are off, and refuse `key` as an owner type. */
  it('refuses when wallets are off and for an owner type of key', async () => {
    const f = fake()
    expect((await refusal(listWallets(context(f.store, false), { tenantId: 't1' }))).code).toBe(
      'AI_TOKENS_FEATURE_DISABLED'
    )
    expect((await refusal(listWalletsAcrossTenants(context(f.store, false), {}))).code).toBe(
      'AI_TOKENS_FEATURE_DISABLED'
    )
    expect(
      (await refusal(listWallets(context(f.store), { tenantId: 't1', ownerType: 'key' }))).code
    ).toBe('AI_TOKENS_INVALID_QUERY')
  })
})

describe('what a read asks of the store and what a cursor is bound to', () => {
  const at = '2026-01-01T00:00:00.000Z'
  const entriesId = (): string =>
    queryId({
      read: 'walletEntries',
      tenantId: 't1',
      owner: { type: 'user', id: 'u1' },
      order: 'desc'
    })

  /** The window a caller names reaches the store as it was written, whole or one-sided. */
  it('hands the store the window it was asked for', async () => {
    const from = new Date('2026-01-01T00:00:00.000Z')
    const to = new Date('2026-01-02T00:00:00.000Z')
    const both = fake()
    await listWalletEntries(context(both.store), entriesArgs({ from, to }))
    expect(argOf(both, 'listEntriesAfter', 0, 1)).toMatchObject({ from, to })
    const early = fake()
    await listWalletEntries(context(early.store), entriesArgs({ from }))
    expect(argOf(early, 'listEntriesAfter', 0, 1)).toMatchObject({ from })
    expect(argOf(early, 'listEntriesAfter', 0, 1)).not.toHaveProperty('to')
    const late = fake()
    await listWalletEntries(context(late.store), entriesArgs({ to }))
    expect(argOf(late, 'listEntriesAfter', 0, 1)).toMatchObject({ to })
    expect(argOf(late, 'listEntriesAfter', 0, 1)).not.toHaveProperty('from')
  })

  /** A cursor of an entries page is the digest of the read, the tenant, the owner, the order and the filter: a hand-built one is accepted. */
  it('accepts an entries cursor built for this read, at the edges of a sequence number', async () => {
    for (const seq of ['0', '15', '9223372036854775807']) {
      const f = fake()
      await listWalletEntries(
        context(f.store),
        entriesArgs({ cursor: encodeCursor(entriesId(), [seq, at, 'x']) })
      )
      expect(argOf(f, 'listEntriesAfter', 0, 1)).toMatchObject({
        after: { seq: BigInt(seq), createdAt: new Date(at), id: 'x' }
      })
    }
    const none = fake()
    await listWalletEntries(
      context(none.store),
      entriesArgs({ cursor: encodeCursor(entriesId(), ['null', at, 'x']) })
    )
    expect(argOf(none, 'listEntriesAfter', 0, 1)).toMatchObject({ after: { seq: null } })
  })

  /** A sequence number that only starts like one is refused as a cursor, never reaches `BigInt`. */
  it('refuses an entries cursor whose sequence number is not only digits', async () => {
    for (const seq of ['12abc', '1x', '-1', '9223372036854775808']) {
      const f = fake()
      const error = await refusal(
        listWalletEntries(
          context(f.store),
          entriesArgs({ cursor: encodeCursor(entriesId(), [seq, at, 'x']) })
        )
      )
      expect(error.code).toBe('AI_TOKENS_INVALID_QUERY')
      expect(f.methods.listEntriesAfter).not.toHaveBeenCalled()
    }
  })

  /** A wallets cursor built for the tenant read, and one for the across-tenants read, are each accepted by their own read. */
  it('accepts a wallets cursor built for its own read', async () => {
    const own = fake()
    await listWallets(context(own.store), {
      tenantId: 't1',
      cursor: encodeCursor(queryId({ read: 'wallets', tenantId: 't1' }), ['t1', 'user', 'u2'])
    })
    expect(argOf(own, 'listWallets', 0, 0)).toMatchObject({
      after: { tenantId: 't1', ownerType: 'user', ownerId: 'u2' }
    })
    const across = fake()
    await listWalletsAcrossTenants(context(across.store), {
      cursor: encodeCursor(queryId({ read: 'walletsAcrossTenants' }), ['t2', 'user', 'u1'])
    })
    expect(argOf(across, 'listWallets', 0, 0)).toMatchObject({
      after: { tenantId: 't2', ownerType: 'user', ownerId: 'u1' }
    })
  })

  /** A tenant that is not text is refused naming `tenantId`, in each read that takes one. */
  it('names tenantId when it is not usable', async () => {
    const f = fake()
    const named = { code: 'AI_TOKENS_INVALID_QUERY', details: { argument: 'tenantId' } }
    expect(
      await refusal(listWalletEntries(context(f.store), entriesArgs({ tenantId: '' })))
    ).toMatchObject(named)
    expect(await refusal(listWallets(context(f.store), { tenantId: '' }))).toMatchObject(named)
  })

  /** One row of another tenant among rows of the right one is enough to refuse the page. */
  it('refuses a page with one row of another tenant among its own', async () => {
    const f = fake([], {
      listWallets: jest.fn(() =>
        Promise.resolve([wallet('t1', 'u1'), wallet('t2', 'u2'), wallet('t1', 'u3')])
      )
    })
    const error = await refusal(listWallets(context(f.store), { tenantId: 't1' }))
    expect(error).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'foreign' }
    })
  })
})

describe('a read never writes', () => {
  /** Every read path, run over a store that counts writes, ends with none, whatever the store has and whatever it lacks. */
  it('counts zero writes on every read path', async () => {
    const full = fake()
    const bare = fake([
      'listEntriesAfter',
      'listWallets',
      'heldFor',
      'balanceBreakdown',
      'summarize'
    ])
    const missing = fake([], { getWallet: jest.fn(() => Promise.resolve(null)) })
    const period = { from: new Date(0), to: new Date(1000) }
    for (const f of [full, bare, missing]) {
      const run = [
        listWalletEntries(context(f.store), entriesArgs()),
        listWallets(context(f.store), { tenantId: 't1' }),
        listWalletsAcrossTenants(context(f.store), {}),
        getWalletSummary(context(f.store), entriesArgs()),
        getWalletSummary(context(f.store), entriesArgs({ period }))
      ]
      await Promise.allSettled(run)
      expect(f.writes()).toBe(0)
    }
  })
})

describe('a row the views cannot map', () => {
  const unavailable = { code: 'AI_TOKENS_STORE_UNAVAILABLE', details: { reason: 'failed' } }

  /** A malformed entry row is a store failure, never a raw TypeError that carries the driver's text. */
  it('is answered as unavailable on the entries of a wallet', async () => {
    const f = fake([], { listEntriesAfter: jest.fn(() => Promise.resolve([{}])) })
    expect(await refusal(listWalletEntries(context(f.store), entriesArgs()))).toMatchObject(
      unavailable
    )
  })

  /** The same holds for a malformed wallet row of a tenant listing and of the across-tenants listing. */
  it('is answered as unavailable on the wallets of a tenant and across tenants', async () => {
    const f = fake([], { listWallets: jest.fn(() => Promise.resolve([{ tenantId: 't1' }])) })
    expect(await refusal(listWallets(context(f.store), { tenantId: 't1' }))).toMatchObject(
      unavailable
    )
    expect(await refusal(listWalletsAcrossTenants(context(f.store), {}))).toMatchObject(unavailable)
  })
})
