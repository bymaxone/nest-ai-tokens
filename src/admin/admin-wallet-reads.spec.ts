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
    // A direct cast is TS2352: "Conversion of type '{ [x: string]: jest.Mock<any, any, any>; }' to type 'IAiTokensStore' may be a mistake".
    store: { ...writes, ...kept } as unknown as IAiTokensStore,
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
      limit: 3
    })
  })

  /** The across-tenants listing names no tenant to the store. */
  it('lists across tenants without a tenant', async () => {
    const f = fake()
    await listWalletsAcrossTenants(context(f.store), {})
    expect(f.methods.listWallets).toHaveBeenCalledWith({ limit: 3 })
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

describe('getWalletSummary', () => {
  /** The arguments of a summary of the owner of `fake()`'s wallet. */
  const args = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    tenantId: 't1',
    owner: { type: 'user', id: 'u1' },
    ...over
  })

  /** A wallet with everything the store can tell gives every field; a wallet in credit leaves the whole configured overdraft. */
  it('summarises a wallet with held, expiring and the last movement', async () => {
    const soon = new Date(Date.now() + 86_400_000)
    const later = new Date(Date.now() + 90 * 86_400_000)
    const f = fake([], {
      balanceBreakdown: jest.fn(() =>
        Promise.resolve({
          buckets: [
            { remainingNanoUsd: 100_000_000n, expiresAt: soon },
            { remainingNanoUsd: 200_000_000n, expiresAt: later },
            { remainingNanoUsd: 0n, expiresAt: soon },
            { remainingNanoUsd: 900_000_000n },
            { remainingNanoUsd: 800_000_000n, expiresAt: new Date(Date.now() - 1000) }
          ]
        })
      )
    })
    const view = await getWalletSummary(context(f.store), args())
    expect(view).toMatchObject({
      owner: { type: 'user', id: 'u1' },
      isCreated: true,
      balanceNanoUsd: '2000000000',
      balanceCredits: '2000.000000',
      held: { nanoUsd: '250000000', credits: '250.000000', count: 2 },
      overdraftRemainingNanoUsd: '300000000',
      expiring: {
        withinMs: 30 * 86_400_000,
        nanoUsd: '100000000',
        credits: '100.000000',
        nextExpiresAt: soon.toISOString()
      },
      lastMovementAt: '2026-02-02T00:00:00.000Z'
    })
    expect(view).not.toHaveProperty('spent')
    expect(f.writes()).toBe(0)
  })

  /** With no bucket that lapses, `nextExpiresAt` is null and the amount is zero. */
  it('has no next expiry when nothing lapses', async () => {
    const f = fake()
    const view = await getWalletSummary(context(f.store), args({ expiringWithinMs: 1000 }))
    expect(view.expiring).toEqual({
      withinMs: 1000,
      nanoUsd: '0',
      credits: '0.000000',
      nextExpiresAt: null
    })
  })

  /** An overdrawn balance leaves no overdraft headroom, never a negative one. */
  it('floors the overdraft left at zero', async () => {
    const f = fake([], {
      getWallet: jest.fn(() =>
        Promise.resolve({
          id: 'w',
          tenantId: 't1',
          ownerType: 'user',
          ownerId: 'u1',
          balanceNanoUsd: -400_000_000n
        })
      ),
      listEntries: jest.fn(() => Promise.resolve({ entries: [] }))
    })
    const view = await getWalletSummary(context(f.store), args())
    expect(view.overdraftRemainingNanoUsd).toBe('0')
    expect(view.lastMovementAt).toBeNull()
  })

  /** An overdrawn balance uses up the configured overdraft by exactly the amount it is below zero, as the access status reports it. */
  it('takes the overdrawn amount off the overdraft left', async () => {
    const f = fake([], {
      getWallet: jest.fn(() =>
        Promise.resolve({
          id: 'w',
          tenantId: 't1',
          ownerType: 'user',
          ownerId: 'u1',
          balanceNanoUsd: -100_000_000n
        })
      ),
      listEntries: jest.fn(() => Promise.resolve({ entries: [] }))
    })
    const view = await getWalletSummary(context(f.store), args())
    expect(view.overdraftRemainingNanoUsd).toBe('200000000')
  })

  /** A summary refuses a wallet the store answers for another tenant instead of showing its balance. */
  it('refuses a wallet of another tenant', async () => {
    const f = fake([], {
      getWallet: jest.fn(() =>
        Promise.resolve({
          id: 'w',
          tenantId: 't2',
          ownerType: 'user',
          ownerId: 'u1',
          balanceNanoUsd: 5n
        })
      )
    })
    const error = await refusal(getWalletSummary(context(f.store), args()))
    expect(error).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'foreign' }
    })
  })

  /** A period adds the spent figures from the usage summary, restricted to the owner and to enforced non-system posted usage. */
  it('adds what was spent in a period', async () => {
    const from = new Date('2026-01-01T00:00:00.000Z')
    const to = new Date('2026-01-31T00:00:00.000Z')
    const f = fake([], {
      summarize: jest.fn(() => Promise.resolve([{ billedCostNanoUsd: 700_000_000n, records: 4 }]))
    })
    const view = await getWalletSummary(context(f.store), args({ period: { from, to } }))
    expect(view.spent).toEqual({
      from: from.toISOString(),
      to: to.toISOString(),
      nanoUsd: '700000000',
      credits: '700.000000',
      calls: 4
    })
    expect(f.methods.summarize).toHaveBeenCalledWith(
      {
        tenantId: 't1',
        scope: { type: 'user', id: 'u1' },
        isSystemCost: false,
        status: ['posted'],
        enforcedOnly: true,
        from,
        to
      },
      []
    )
  })

  /** A period with no usage is zero spent, not missing. */
  it('shows zero spent when nothing matches', async () => {
    const f = fake()
    const view = await getWalletSummary(
      context(f.store),
      args({ period: { from: new Date(0), to: new Date(1000) } })
    )
    expect(view.spent).toMatchObject({ nanoUsd: '0', calls: 0 })
  })

  /** An owner with no wallet is a summary of zeros that is not created; nothing is written and the holds are not read. */
  it('summarises an owner without a wallet as zeros and writes nothing', async () => {
    const f = fake([], { getWallet: jest.fn(() => Promise.resolve(null)) })
    const view = await getWalletSummary(
      context(f.store),
      args({ period: { from: new Date(0), to: new Date(1000) } })
    )
    expect(view).toMatchObject({
      isCreated: false,
      balanceNanoUsd: '0',
      held: { nanoUsd: '0', credits: '0.000000', count: 0 },
      overdraftRemainingNanoUsd: '0',
      expiring: { nanoUsd: '0', nextExpiresAt: null },
      spent: { nanoUsd: '0', calls: 0 },
      lastMovementAt: null
    })
    expect(f.methods.heldFor).not.toHaveBeenCalled()
    expect(f.writes()).toBe(0)
  })

  /** Without `heldFor`, `held` is null and never "0", for a wallet that exists and for one that does not. */
  it('leaves held null when the store cannot tell, never zero', async () => {
    const f = fake(['heldFor'])
    expect((await getWalletSummary(context(f.store), args())).held).toBeNull()
    const none = fake(['heldFor'], { getWallet: jest.fn(() => Promise.resolve(null)) })
    expect((await getWalletSummary(context(none.store), args())).held).toBeNull()
    expect(f.methods.listEntries).toHaveBeenCalled()
  })

  /** Without `balanceBreakdown`, `expiring` is null, for a wallet that exists and for one that does not. */
  it('leaves expiring null when the store cannot split the balance', async () => {
    const f = fake(['balanceBreakdown'])
    expect((await getWalletSummary(context(f.store), args())).expiring).toBeNull()
    const none = fake(['balanceBreakdown'], { getWallet: jest.fn(() => Promise.resolve(null)) })
    expect((await getWalletSummary(context(none.store), args())).expiring).toBeNull()
  })

  /** A period on a store without `summarize` is refused as unsupported, and nothing falls back to the ledger query. */
  it('refuses a period on a store without summarize', async () => {
    const f = fake(['summarize'])
    const error = await refusal(
      getWalletSummary(
        context(f.store),
        args({ period: { from: new Date(0), to: new Date(1000) } })
      )
    )
    expect(error).toMatchObject({
      code: 'AI_TOKENS_NOT_SUPPORTED',
      details: { method: 'summarize' }
    })
    expect(f.methods.getWallet).not.toHaveBeenCalled()
  })

  /** A bad period is refused naming the argument; no period at all is fine. */
  it('refuses a malformed period', async () => {
    const f = fake()
    expect((await refusal(getWalletSummary(context(f.store), args({ period: 'x' })))).code).toBe(
      'AI_TOKENS_INVALID_QUERY'
    )
    expect(
      (
        await refusal(
          getWalletSummary(
            context(f.store),
            args({ period: { from: new Date(5), to: new Date(5) } })
          )
        )
      ).code
    ).toBe('AI_TOKENS_INVALID_QUERY')
  })

  /** A module without wallets refuses; a raw store failure becomes unavailable. */
  it('refuses when wallets are off and maps a store failure', async () => {
    const f = fake([], { getWallet: jest.fn(() => Promise.reject(new Error('boom'))) })
    expect((await refusal(getWalletSummary(context(f.store, false), args()))).code).toBe(
      'AI_TOKENS_FEATURE_DISABLED'
    )
    expect(await refusal(getWalletSummary(context(f.store), args()))).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'failed' }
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
