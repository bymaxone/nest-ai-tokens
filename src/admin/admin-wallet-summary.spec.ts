/**
 * @fileoverview The wallet summary of the admin service: what a summary holds, what a store without a method leaves out, how the
 * overdraft left is counted, how a wallet of another tenant is refused and how a failure of the store reaches a caller.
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
import { resolveAdminOptions } from './admin-options'
import type { AdminReadContext } from './admin-reads-common'
import { expiringAt, getWalletSummary } from './admin-wallet-summary'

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

  /** The summary names `tenantId` when it is not usable. */
  it('names tenantId when it is not usable', async () => {
    const error = await refusal(getWalletSummary(context(fake().store), args({ tenantId: '' })))
    expect(error).toMatchObject({
      code: 'AI_TOKENS_INVALID_QUERY',
      details: { argument: 'tenantId' }
    })
  })

  /** Only a bucket with something left that lapses after the instant counts, and one that lapses exactly at the end of the span does too. */
  it('counts only live buckets, and one that lapses exactly at the end of the span', () => {
    const now = Date.parse('2026-06-01T00:00:00.000Z')
    const edge = new Date(now + 1000)
    const credits = { rate: 1_000_000n, decimals: 6 }
    const view = expiringAt(
      [
        { remainingNanoUsd: 0n, expiresAt: new Date(now + 10) },
        { remainingNanoUsd: -5n, expiresAt: new Date(now + 20) },
        { remainingNanoUsd: 7n, expiresAt: new Date(now) },
        { remainingNanoUsd: 9n, expiresAt: edge },
        { remainingNanoUsd: 11n, expiresAt: new Date(now + 1001) },
        { remainingNanoUsd: 13n }
      ],
      now,
      1000,
      credits
    )
    expect(view).toMatchObject({ nanoUsd: '9', nextExpiresAt: edge.toISOString() })
  })

  /** Once the caller was refused at the limit or on abort, the summary asks the store for nothing more. */
  it('asks the store for nothing more after the caller aborted', async () => {
    const controller = new AbortController()
    let release: (value: unknown) => void = () => undefined
    const f = fake([], {
      getWallet: jest.fn(
        () =>
          new Promise((resolve) => {
            release = resolve
          })
      )
    })
    const pending = refusal(
      getWalletSummary(
        context(f.store),
        args({ signal: controller.signal, period: { from: new Date(0), to: new Date(1000) } })
      )
    )
    controller.abort()
    release({
      id: 'w',
      tenantId: 't1',
      ownerType: 'user',
      ownerId: 'u1',
      balanceNanoUsd: 1n
    })
    expect(await pending).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'aborted' }
    })
    await new Promise((resolve) => setImmediate(resolve))
    for (const name of ['summarize', 'heldFor', 'balanceBreakdown', 'listEntries']) {
      expect(f.methods[name]).not.toHaveBeenCalled()
    }
  })

  /** The last movement is asked for as the newest entry only. */
  it('asks the store for the newest entry only', async () => {
    const f = fake()
    await getWalletSummary(context(f.store), args())
    expect(f.methods.listEntries).toHaveBeenCalledWith(
      { tenantId: 't1', ownerType: 'user', ownerId: 'u1' },
      { limit: 1, order: 'desc' }
    )
  })

  /** A summary without a period needs no `summarize`. */
  it('summarises without a period on a store without summarize', async () => {
    const f = fake(['summarize'])
    const view = await getWalletSummary(context(f.store), args())
    expect(view).not.toHaveProperty('spent')
  })

  /** The overdraft left is exact at its edges: one nano of balance, one nano left, and nothing left. */
  it('counts the overdraft left to the nano at its edges', async () => {
    const left = async (balanceNanoUsd: bigint): Promise<string> => {
      const f = fake([], {
        getWallet: jest.fn(() =>
          Promise.resolve({
            id: 'w',
            tenantId: 't1',
            ownerType: 'user',
            ownerId: 'u1',
            balanceNanoUsd
          })
        )
      })
      return (await getWalletSummary(context(f.store), args())).overdraftRemainingNanoUsd
    }
    expect(await left(1n)).toBe('300000000')
    expect(await left(0n)).toBe('300000000')
    expect(await left(-299_999_999n)).toBe('1')
    expect(await left(-300_000_000n)).toBe('0')
  })

  /**
   * A period adds the spent figures from the usage summary, restricted to the owner and to enforced non-system posted usage. The period
   * ends before its `to`, while a ledger filter keeps a record at its own `to`, so the store is asked up to one millisecond earlier.
   */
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
        to: new Date(to.getTime() - 1)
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
