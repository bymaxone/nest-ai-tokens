/**
 * @fileoverview What an export takes from the parameters the host passed: it reads each member once, by name, before the first await, so a
 * host that edits or reuses its object while the export runs, or that passes a class whose members are accessors or inherited, gets rows and
 * an audit event that name the same slice.
 * @layer test
 */

import type { Readable } from 'node:stream'
import type { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type {
  AiTokensAdminAudit,
  IAiTokensStore,
  UsageSummary,
  WalletEntry,
  WalletEntryWithUsage
} from '@bymax-one/nest-ai-tokens'
import { makeFullStore } from '../../test/fakes/full-store'
import { resolveAdminOptions } from './admin-options'
import type { AdminReadContext } from './admin-reads-common'
import { adminAuditThrough } from '../server/utils/actor'
import { exportUsageSummary, exportWalletEntries } from './admin-exports'
import { destroyExportStreamsAfterEach } from '../../test/fakes/export-streams'

destroyExportStreamsAfterEach()

const FROM = '2026-01-01T00:00:00.000Z'
const TO = '2026-02-01T00:00:00.000Z'

/** One wallet entry. */
function entry(id: string): WalletEntryWithUsage {
  const base: WalletEntry = {
    id,
    walletId: 'w1',
    type: 'grant',
    amountNanoUsd: 5_000_000_000n,
    priority: 0,
    effectiveAt: new Date(FROM),
    idempotencyKey: `key-${id}`,
    createdAt: new Date(FROM),
    seq: 7n
  }
  return { entry: base, usage: null }
}

/** One usage group. */
function group(keys: Record<string, string>): UsageSummary {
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
    cacheSavingsNanoUsd: 40n
  }
}

/** The context of an export over `store`, with pages of one row. */
function context(store: IAiTokensStore, withWallets = true): AdminReadContext {
  return {
    store,
    wallets: withWallets
      ? {
          enabled: true,
          creditRateNanoUsd: 1_000_000n,
          overdraftNanoUsd: 0n,
          burnOrder: 'expiry'
        }
      : { enabled: false },
    bounds: resolveAdminOptions({ defaultPageSize: 1, maxPageSize: 1 }, 500)
  }
}

/** What a stream wrote. */
async function drain(stream: Readable): Promise<string> {
  let text = ''
  for await (const chunk of stream) text += String(chunk)
  return text
}

/** The audit hook, which records its calls. */
function hook(): jest.Mock<Promise<void>, [string, Record<string, unknown>, unknown?]> {
  return jest.fn((_action: string, _details: Record<string, unknown>, _options?: unknown) =>
    Promise.resolve()
  )
}

/** The details of the one audit event a hook saw. */
function eventOf(
  audit: jest.Mock<Promise<void>, [string, Record<string, unknown>, unknown?]>
): Record<string, unknown> {
  expect(audit).toHaveBeenCalledTimes(1)
  return (audit.mock.calls[0] as unknown[])[1] as Record<string, unknown>
}

/** What the store was asked of a wallet: the ref and the query of each page. */
interface EntriesCall {
  ref: { ownerType: string; ownerId: string }
  query: { kinds?: string[]; from?: Date; to?: Date; after?: { id: string } }
}

/** A store of three entries, served a page at a time, that runs `between` after each page is asked. */
function pagedStore(between: (page: number) => void): {
  store: IAiTokensStore
  calls: EntriesCall[]
} {
  const rows = [entry('a'), entry('b'), entry('c')]
  const calls: EntriesCall[] = []
  const read = jest.fn(
    (ref: EntriesCall['ref'], query: EntriesCall['query'] & { limit: number }) => {
      calls.push({ ref: { ...ref }, query: { ...query } })
      const start =
        query.after === undefined ? 0 : rows.findIndex((r) => r.entry.id === query.after?.id) + 1
      between(calls.length)
      return Promise.resolve(rows.slice(start, start + query.limit))
    }
  )
  return { store: { ...makeFullStore(), listEntriesAfter: read }, calls }
}

/** A store whose summary waits for `release` and counts the filters it was asked for. */
function gatedUsageStore(release: Promise<void>): {
  store: IAiTokensStore
  filters: unknown[]
} {
  const filters: unknown[] = []
  const summarize = jest.fn(async (filter: unknown, by: string[]) => {
    filters.push(filter)
    await release
    return by.length === 0 ? [group({})] : [group({ feature: 'a' })]
  })
  return { store: { ...makeFullStore(), summarize }, filters }
}

describe('a wallet export and the parameters it was given', () => {
  /** One params object reused by a batch: the event of each export names the owner and the window that export read. */
  it('records the slice it read when the host edits its parameters between two pages', async () => {
    const given = {
      tenantId: 't1',
      owner: { type: 'user', id: 'u1' },
      from: new Date(FROM),
      to: new Date(TO),
      kinds: ['grant', 'debit']
    }
    const { store, calls } = pagedStore((page) => {
      if (page !== 1) return
      given.owner.id = 'u2'
      given.from.setTime(0)
      given.to.setTime(1)
      given.kinds[0] = 'debit'
    })
    const audit = hook()
    const text = await drain(
      await exportWalletEntries(context(store), audit, given, 'csv', undefined)
    )
    expect(calls.length).toBeGreaterThan(1)
    for (const call of calls) {
      expect(call.ref.ownerId).toBe('u1')
      expect(call.query.from?.toISOString()).toBe(FROM)
      expect(call.query.to?.toISOString()).toBe(TO)
      expect(call.query.kinds).toEqual(['grant', 'debit'])
    }
    expect(text.split('\r\n').length).toBe(5)
    expect(eventOf(audit)).toMatchObject({
      owner: { type: 'user', id: 'u1' },
      from: FROM,
      to: TO,
      kinds: ['grant', 'debit']
    })
  })

  /** A class whose window, kinds and owner are accessors or inherited is read as a plain object would be. */
  it('applies members that come from a getter or a prototype, and records them', async () => {
    class Params {
      readonly tenantId = 't1'
      get owner(): { type: string; id: string } {
        return { type: 'user', id: 'u1' }
      }
      get kinds(): string[] {
        return ['debit']
      }
      get from(): Date {
        return new Date(FROM)
      }
    }
    const { store, calls } = pagedStore(() => undefined)
    const audit = hook()
    await exportWalletEntries(context(store), audit, new Params(), 'csv', undefined)
    expect(calls[0]?.ref.ownerId).toBe('u1')
    expect(calls[0]?.query.kinds).toEqual(['debit'])
    expect(calls[0]?.query.from?.toISOString()).toBe(FROM)
    expect(eventOf(audit)).toMatchObject({ kinds: ['debit'], from: FROM })
  })
})

/** A module with no wallets refuses a wallet export first, before it looks at the owner, the kinds or the window. */
describe('a wallet export of a module with no wallets', () => {
  it('is refused as disabled before its other parameters are checked', async () => {
    const { store } = pagedStore(() => undefined)
    const off = context(store, false)
    const audit = hook()
    const refused = await exportWalletEntries(
      off,
      audit,
      { tenantId: 't1', owner: { type: 'nobody', id: 'u1' }, kinds: [] },
      'csv',
      undefined
    ).catch((error: unknown) => error as { getResponse: () => { error: { code: string } } })
    expect(
      (refused as { getResponse: () => { error: { code: string } } }).getResponse().error.code
    ).toBe('AI_TOKENS_FEATURE_DISABLED')
    expect(audit).not.toHaveBeenCalled()
  })
})

describe('a usage export and the parameters it was given', () => {
  const window = (): { from: Date; to: Date } => ({ from: new Date(FROM), to: new Date(TO) })

  /** The host edits its object while the store is answering: rows and event keep the slice that was asked. */
  it('records the slice it read when the host edits its parameters while the store answers', async () => {
    let open: () => void = () => undefined
    const { store, filters } = gatedUsageStore(new Promise<void>((resolve) => (open = resolve)))
    const given = {
      tenantId: 't1',
      ...window(),
      groupBy: ['feature'],
      scope: { type: 'user', id: 's1' },
      filters: { feature: 'chat' }
    }
    const audit = hook()
    const pending = exportUsageSummary(context(store), audit, given, 'csv', undefined)
    await new Promise((resolve) => setImmediate(resolve))
    given.scope.id = 's2'
    given.filters.feature = 'other'
    given.groupBy[0] = 'model'
    given.from.setTime(0)
    given.to.setTime(1)
    open()
    await drain(await pending)
    expect(filters[0]).toMatchObject({
      scope: { type: 'user', id: 's1' },
      from: new Date(FROM),
      feature: 'chat'
    })
    expect(eventOf(audit)).toMatchObject({
      from: FROM,
      to: TO,
      groupBy: ['feature'],
      scope: { type: 'user', id: 's1' },
      filters: { feature: 'chat' }
    })
  })

  /** A class whose scope, filters and window are accessors or inherited exports the narrowed slice and says so. */
  it('applies members that come from a getter or a prototype, and records them', async () => {
    class Params {
      readonly tenantId = 't1'
      readonly groupBy = ['feature']
      get scope(): { type: string; id: string } {
        return { type: 'user', id: 's1' }
      }
      get filters(): { feature: string } {
        return { feature: 'chat' }
      }
      get from(): Date {
        return new Date(FROM)
      }
      get to(): Date {
        return new Date(TO)
      }
    }
    const { store, filters } = gatedUsageStore(Promise.resolve())
    const audit = hook()
    await drain(await exportUsageSummary(context(store), audit, new Params(), 'csv', undefined))
    expect(filters[0]).toMatchObject({ scope: { type: 'user', id: 's1' }, feature: 'chat' })
    expect(eventOf(audit)).toMatchObject({
      scope: { type: 'user', id: 's1' },
      filters: { feature: 'chat' }
    })
  })
})

describe('a member that answers differently each time it is read', () => {
  /** A members list for a plain object whose `name` accessor answers the next of `answers` at each read, and counts the reads. */
  function changing(
    name: string,
    answers: readonly unknown[]
  ): { reads: () => number; into: object } {
    let count = 0
    const into = {}
    Object.defineProperty(into, name, {
      enumerable: true,
      get: (): unknown => answers[Math.min(count++, answers.length - 1)]
    })
    return { reads: () => count, into }
  }

  /** The tenant the rows are read for is the one the event names, and the member is read once. */
  it('reads the tenant of a wallet export once', async () => {
    const { store, calls } = pagedStore(() => undefined)
    const tenant = changing('tenantId', ['t1', 't2'])
    const given = Object.defineProperties(
      { owner: { type: 'user', id: 'u1' } },
      Object.getOwnPropertyDescriptors(tenant.into)
    )
    const audit = hook()
    await exportWalletEntries(context(store), audit, given, 'csv', undefined)
    expect(tenant.reads()).toBe(1)
    expect(calls.length).toBeGreaterThan(0)
    expect(eventOf(audit)).toMatchObject({ tenantId: 't1' })
  })

  /** As above for a usage export, whose store filter carries the tenant. */
  it('reads the tenant of a usage export once', async () => {
    const { store, filters } = gatedUsageStore(Promise.resolve())
    const tenant = changing('tenantId', ['t1', 't2'])
    const given = Object.defineProperties(
      { from: new Date(FROM), to: new Date(TO), groupBy: ['feature'] },
      Object.getOwnPropertyDescriptors(tenant.into)
    )
    const audit = hook()
    await drain(await exportUsageSummary(context(store), audit, given, 'csv', undefined))
    expect(tenant.reads()).toBe(1)
    expect(filters[0]).toMatchObject({ tenantId: 't1' })
    expect(eventOf(audit)).toMatchObject({ tenantId: 't1' })
  })

  /** The columns, the rows read and the event name the same dimensions, and the member is read once. */
  it('reads the dimensions of a usage export once', async () => {
    const { store } = gatedUsageStore(Promise.resolve())
    const dimensions = changing('groupBy', [['feature'], ['model']])
    const given = Object.defineProperties(
      { tenantId: 't1', from: new Date(FROM), to: new Date(TO) },
      Object.getOwnPropertyDescriptors(dimensions.into)
    )
    const audit = hook()
    const text = await drain(
      await exportUsageSummary(context(store), audit, given, 'csv', undefined)
    )
    expect(dimensions.reads()).toBe(1)
    expect(text.split('\r\n')[0]?.startsWith('feature,')).toBe(true)
    expect(eventOf(audit)).toMatchObject({ groupBy: ['feature'] })
  })

  /** Each filter is checked and then used, so a getter that answers differently the second time would pass the check and filter on another value. */
  it('reads each filter of a usage export once', async () => {
    const { store, filters } = gatedUsageStore(Promise.resolve())
    const reads: Record<string, number> = {}
    const answers: Record<string, unknown> = {
      feature: 'chat',
      provider: 'openai',
      model: 'gpt',
      operation: 'chat',
      serviceTier: 'standard',
      isSystemCost: false
    }
    const given: Record<string, unknown> = {}
    for (const [name, value] of Object.entries(answers)) {
      Object.defineProperty(given, name, {
        enumerable: true,
        get: (): unknown => {
          reads[name] = (reads[name] ?? 0) + 1
          return value
        }
      })
    }
    const audit = hook()
    await drain(
      await exportUsageSummary(
        context(store),
        audit,
        {
          tenantId: 't1',
          from: new Date(FROM),
          to: new Date(TO),
          groupBy: ['feature'],
          filters: given
        },
        'csv',
        undefined
      )
    )
    expect(reads).toEqual({
      feature: 1,
      provider: 1,
      model: 1,
      operation: 1,
      serviceTier: 1,
      isSystemCost: 1
    })
    expect(filters[0]).toMatchObject({ feature: 'chat', provider: 'openai', model: 'gpt' })
    expect(eventOf(audit)).toMatchObject({ filters: { feature: 'chat', provider: 'openai' } })
  })
})

describe('the actor of an export', () => {
  const WALLET = { tenantId: 't1', owner: { type: 'user', id: 'u1' } }
  const USAGE = { tenantId: 't1', from: new Date(FROM), to: new Date(TO), groupBy: ['feature'] }

  /** The actor the hook was handed, which is what the event names. */
  function actorGiven(audit: ReturnType<typeof hook>): unknown {
    expect(audit).toHaveBeenCalledTimes(1)
    return ((audit.mock.calls[0] as unknown[])[2] as { actor?: unknown }).actor
  }

  /** Both exports, each over a store that lets `between` run while it answers. */
  function exportsWith(
    between: () => void
  ): Record<
    'wallet' | 'usage',
    (options: unknown, audit: AiTokensAdminAudit) => Promise<Readable>
  > {
    return {
      wallet: (options, audit) =>
        exportWalletEntries(context(pagedStore(between).store), audit, WALLET, 'csv', options),
      usage: (options, audit) => {
        const release = Promise.resolve().then(between)
        return exportUsageSummary(
          context(gatedUsageStore(release).store),
          audit,
          USAGE,
          'csv',
          options
        )
      }
    }
  }

  it.each(['wallet', 'usage'] as const)(
    'names the actor the %s export was called with',
    async (which) => {
      const options = { actor: 'first' }
      const audit = hook()
      const run = exportsWith(() => {
        options.actor = 'second'
      })[which]
      await drain(await run(options, audit))
      expect(actorGiven(audit)).toBe('first')
    }
  )

  it.each(['wallet', 'usage'] as const)('reads the actor of the %s export once', async (which) => {
    let reads = 0
    const options = {}
    Object.defineProperty(options, 'actor', {
      enumerable: true,
      get: (): string => `actor-${String(++reads)}`
    })
    const audit = hook()
    await drain(await exportsWith(() => undefined)[which](options, audit))
    expect(reads).toBe(1)
    expect(actorGiven(audit)).toBe('actor-1')
  })

  it.each(['wallet', 'usage'] as const)(
    'refuses a bad actor of the %s export with no stream',
    async (which) => {
      const inner = jest.fn(() => Promise.resolve())
      const audit = adminAuditThrough({ audit: inner })
      const run = exportsWith(() => undefined)[which]
      const unreadable = {}
      Object.defineProperty(unreadable, 'actor', {
        get: (): string => {
          throw new Error('host')
        }
      })
      class Operator {
        readonly actor = 'line\nbreak'
      }
      const refusals = [
        { actor: '' },
        { actor: 'a\nb' },
        { actor: 5 },
        unreadable,
        new Operator(),
        null,
        'someone',
        ['x']
      ]
      for (const options of refusals) {
        const refused = await run(options, audit).catch(
          (error: unknown) => error as { getResponse: () => { error: { code: string } } }
        )
        expect(
          (refused as { getResponse: () => { error: { code: string } } }).getResponse().error.code
        ).toBe('AI_TOKENS_INVALID_CONFIG')
      }
      expect(inner).not.toHaveBeenCalled()
    }
  )

  /** The reason an export refused with, or `undefined` when it did not refuse. */
  async function refusedWith(run: Promise<Readable>): Promise<string | undefined> {
    try {
      await run
    } catch (error) {
      const body = (error as AiTokensException).getResponse() as {
        error: { code: string; details?: { reason?: string } }
      }
      return `${body.error.code} ${body.error.details?.reason ?? ''}`
    }
    return undefined
  }

  /** The two exports over a store that holds no row at all. */
  function emptyExports(): Record<
    'wallet' | 'usage',
    (options: unknown, audit: AiTokensAdminAudit) => Promise<Readable>
  > {
    const store: IAiTokensStore = {
      ...makeFullStore(),
      listEntriesAfter: () => Promise.resolve([]),
      summarize: () => Promise.resolve([])
    }
    return {
      wallet: (options, audit) =>
        exportWalletEntries(context(store), audit, WALLET, 'csv', options),
      usage: (options, audit) => exportUsageSummary(context(store), audit, USAGE, 'csv', options)
    }
  }

  /** A name the options do not take is refused by the real hook with no stream, whether or not the export has a row to write. */
  it.each(['wallet', 'usage'] as const)(
    'refuses a name the options of the %s export do not take, with rows or none',
    async (which) => {
      for (const run of [exportsWith(() => undefined)[which], emptyExports()[which]]) {
        const inner = jest.fn(() => Promise.resolve())
        const audit = adminAuditThrough({ audit: inner })
        expect(await refusedWith(run({ actor: 'op', actorId: 'x' }, audit))).toBe(
          'AI_TOKENS_INVALID_CONFIG options.actorId is not an option of this call'
        )
        expect(inner).not.toHaveBeenCalled()
      }
    }
  )

  /** A name whose getter throws, or an own `__proto__`, is a name of the options like another: refused, and the host's error never repeated. */
  it.each(['wallet', 'usage'] as const)(
    'refuses a hostile name in the options of the %s export',
    async (which) => {
      const throwing = { actor: 'op' }
      Object.defineProperty(throwing, 'other', {
        enumerable: true,
        get: (): never => {
          throw new Error('host-private-text')
        }
      })
      const planted = JSON.parse('{"__proto__":{"actor":"forged"},"actor":"op"}') as object
      const run = exportsWith(() => undefined)[which]
      for (const options of [throwing, planted]) {
        const inner = jest.fn(() => Promise.resolve())
        const reason = await refusedWith(run(options, adminAuditThrough({ audit: inner })))
        expect(reason).toMatch(/^AI_TOKENS_INVALID_CONFIG /)
        expect(reason).not.toContain('host-private-text')
        expect(inner).not.toHaveBeenCalled()
      }
    }
  )
})
