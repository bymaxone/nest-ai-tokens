/**
 * @fileoverview The two exports of the admin plane: the rows and columns they write, the ceiling that refuses before the first byte, the
 * checks they share with the reads, and the one audit event of an export that passes them.
 * @layer test
 */

import type { Readable } from 'node:stream'
import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type {
  IAiTokensStore,
  UsageSummary,
  WalletEntry,
  WalletEntryWithUsage
} from '@bymax-one/nest-ai-tokens'
import { makeFullStore } from '../../test/fakes/full-store'
import { resolveAdminOptions } from './admin-options'
import type { AdminReadContext } from './admin-reads-common'
import { exportUsageSummary, exportWalletEntries } from './admin-exports'
import { destroyExportStreamsAfterEach } from '../../test/fakes/export-streams'

destroyExportStreamsAfterEach()

/** The window the usage exports ask for. */
const WINDOW = {
  from: new Date('2026-01-01T00:00:00.000Z'),
  to: new Date('2026-02-01T00:00:00.000Z')
}

/** One wallet entry. */
function entry(id: string, over: Partial<WalletEntry> = {}): WalletEntryWithUsage {
  return {
    entry: {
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
    },
    usage: null
  }
}

/** One usage group. */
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

/** The context of an export over `store`. */
function context(
  store: IAiTokensStore,
  over: {
    maxExportRows?: number
    maxPageSize?: number
    maxGroups?: number
    defaultPageSize?: number
    timeoutMs?: number
  } = {}
): AdminReadContext {
  return {
    store,
    wallets: {
      enabled: true,
      creditRateNanoUsd: 1_000_000n,
      overdraftNanoUsd: 0n,
      burnOrder: 'expiry'
    },
    bounds: resolveAdminOptions(
      { defaultPageSize: 2, maxPageSize: over.maxPageSize ?? 2, ...over },
      500
    )
  }
}

/** The question of a page of entries, as far as this spec reads it. */
interface EntriesQuery {
  limit: number
  after?: { id: string }
}

/** A store whose `listEntriesAfter` answers with `rows` in pages, as the port does: after the position given, `limit` rows. */
function entriesStore(rows: readonly WalletEntryWithUsage[]): {
  store: IAiTokensStore
  read: jest.Mock<Promise<WalletEntryWithUsage[]>, [unknown, EntriesQuery]>
} {
  const read = jest.fn((_ref: unknown, query: EntriesQuery) => {
    const start =
      query.after === undefined ? 0 : rows.findIndex((r) => r.entry.id === query.after?.id) + 1
    return Promise.resolve(rows.slice(start, start + query.limit))
  })
  return { store: { ...makeFullStore(), listEntriesAfter: read }, read }
}

/** What a stream wrote. */
async function drain(stream: Readable): Promise<string> {
  let text = ''
  for await (const chunk of stream) text += String(chunk)
  return text
}

/** The code and details a promise is refused with. */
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

/** The audit hook, which records its calls. */
function hook(): jest.Mock<Promise<void>, [string, Record<string, unknown>, unknown?]> {
  return jest.fn((_action: string, _details: Record<string, unknown>, _options?: unknown) =>
    Promise.resolve()
  )
}

/** The parameters of a wallet export. */
const WALLET = { tenantId: 't1', owner: { type: 'user', id: 'u1' } }

const ENTRY_HEADER =
  'id,at,effectiveAt,kind,isSystemGenerated,amountNanoUsd,amountCredits,balanceAfterNanoUsd,balanceAfterCredits,' +
  'description,expiresAt,refundsEntryId,usageRecordId,usageFeature,usageProvider,usageModel,usageOperation,usageTotalTokens\r\n'

describe('exportWalletEntries', () => {
  /** The rows of every page arrive, in order, one chunk each, after the header. */
  it('writes every page as CSV', async () => {
    const { store, read } = entriesStore([entry('a'), entry('b'), entry('c')])
    const audit = hook()
    const stream = await exportWalletEntries(context(store), audit, WALLET, 'csv', undefined)
    const text = await drain(stream)
    const lines = text.split('\r\n')
    expect(`${lines[0] ?? ''}\r\n`).toBe(ENTRY_HEADER)
    expect(lines.slice(1, 4).map((line) => line.split(',')[0])).toEqual(['a', 'b', 'c'])
    expect(lines).toHaveLength(5)
    expect(lines[1]).toBe(
      'a,2026-01-02T00:00:00.000Z,2026-01-01T00:00:00.000Z,grant,false,5000000000,5000.000000,,,,,,,,,,,'
    )
    expect(read).toHaveBeenCalledTimes(2)
  })

  /** The store is asked for the page size of the module, and for no more than the ceiling can use. */
  it('asks the store for a page the ceiling can use', async () => {
    const { store, read } = entriesStore([entry('a')])
    await exportWalletEntries(
      context(store, { maxExportRows: 1, maxPageSize: 5 }),
      hook(),
      WALLET,
      'csv',
      undefined
    )
    expect(read.mock.calls[0]?.[1].limit).toBe(3)
    const wide = entriesStore([entry('a')])
    await exportWalletEntries(
      context(wide.store, { maxPageSize: 5 }),
      hook(),
      WALLET,
      'csv',
      undefined
    )
    expect(wide.read.mock.calls[0]?.[1].limit).toBe(6)
  })

  /** A `limit` or a `cursor` of the caller is not used: the export starts at the first row. */
  it('ignores the limit and the cursor of the caller', async () => {
    const { store } = entriesStore([entry('a'), entry('b')])
    const stream = await exportWalletEntries(
      context(store),
      hook(),
      { ...WALLET, limit: 1, cursor: 'garbage' },
      'json',
      undefined
    )
    expect((JSON.parse(await drain(stream)) as unknown[]).length).toBe(2)
  })

  /** A refusal of the ceiling comes before any stream, and before the audit event. */
  it('refuses above the ceiling before the first byte and records nothing', async () => {
    const { store } = entriesStore([entry('a'), entry('b'), entry('c'), entry('d')])
    const audit = hook()
    const refused = await refusal(
      exportWalletEntries(context(store, { maxExportRows: 3 }), audit, WALLET, 'csv', undefined)
    )
    expect(refused).toMatchObject({
      code: 'AI_TOKENS_LIMIT_EXCEEDED',
      details: { argument: 'maxExportRows' }
    })
    expect(audit).not.toHaveBeenCalled()
  })

  /** Exactly the ceiling is allowed, and records one event with the rows written. */
  it('allows exactly the ceiling and records one event', async () => {
    const { store } = entriesStore([entry('a'), entry('b'), entry('c')])
    const audit = hook()
    const options = { actor: 'op-1' }
    const stream = await exportWalletEntries(
      context(store, { maxExportRows: 3 }),
      audit,
      WALLET,
      'json',
      options
    )
    expect(audit).toHaveBeenCalledTimes(1)
    expect(audit).toHaveBeenCalledWith(
      'ai_tokens.admin.export',
      {
        export: 'walletEntries',
        tenantId: 't1',
        format: 'json',
        rows: 3,
        owner: { type: 'user', id: 'u1' }
      },
      options
    )
    expect((JSON.parse(await drain(stream)) as unknown[]).length).toBe(3)
  })

  /** The event says which slice was exported: the owner, each end of the window and the kinds, and only what was given. */
  it('records the owner, the window and the kinds of a wallet export', async () => {
    const { store } = entriesStore([entry('a')])
    const audit = hook()
    await exportWalletEntries(
      context(store),
      audit,
      { ...WALLET, from: WINDOW.from, to: WINDOW.to, kinds: ['grant', 'debit'] },
      'csv',
      undefined
    )
    expect(audit).toHaveBeenCalledWith(
      'ai_tokens.admin.export',
      {
        export: 'walletEntries',
        tenantId: 't1',
        format: 'csv',
        rows: 1,
        owner: { type: 'user', id: 'u1' },
        from: '2026-01-01T00:00:00.000Z',
        to: '2026-02-01T00:00:00.000Z',
        kinds: ['grant', 'debit']
      },
      undefined
    )
  })

  /** One end of the window, given alone, is the only end in the event. */
  it.each([
    ['from', { from: WINDOW.from }, { from: '2026-01-01T00:00:00.000Z' }],
    ['to', { to: WINDOW.to }, { to: '2026-02-01T00:00:00.000Z' }]
  ])('records only the %s end of an open window', async (_end, given, recorded) => {
    const { store } = entriesStore([entry('a')])
    const audit = hook()
    await exportWalletEntries(context(store), audit, { ...WALLET, ...given }, 'json', undefined)
    const details = (audit.mock.calls[0] as unknown[])[1] as Record<string, unknown>
    expect(details).toEqual({
      export: 'walletEntries',
      tenantId: 't1',
      format: 'json',
      rows: 1,
      owner: { type: 'user', id: 'u1' },
      ...recorded
    })
    expect(Object.keys(details).sort()).toEqual(
      Object.keys(recorded).concat(['export', 'format', 'owner', 'rows', 'tenantId']).sort()
    )
  })

  /** A refusal of the actor happens before the stream exists, and nothing is written. */
  it('refuses a bad actor and opens no stream', async () => {
    const { store } = entriesStore([entry('a')])
    const bad = jest.fn(() =>
      Promise.reject(
        new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, { reason: 'actor' })
      )
    )
    const refused = await refusal(
      exportWalletEntries(context(store), bad, WALLET, 'csv', { actor: '' })
    )
    expect(refused.code).toBe('AI_TOKENS_INVALID_CONFIG')
  })

  /** A format that is not CSV or JSON is refused before the store is read. */
  it.each(['xml', 'CSV', undefined, 7])('refuses the format %j', async (format) => {
    const { store, read } = entriesStore([entry('a')])
    const refused = await refusal(
      exportWalletEntries(context(store), hook(), WALLET, format, undefined)
    )
    expect(refused).toMatchObject({
      code: 'AI_TOKENS_INVALID_QUERY',
      details: { argument: 'format' }
    })
    expect(read).not.toHaveBeenCalled()
  })

  /** What the read refuses, the export refuses: a missing tenant, a bad window. */
  it('refuses what the read refuses', async () => {
    const { store } = entriesStore([])
    const missing = await refusal(
      exportWalletEntries(context(store), hook(), { owner: WALLET.owner }, 'csv', undefined)
    )
    expect(missing).toMatchObject({
      code: 'AI_TOKENS_INVALID_QUERY',
      details: { argument: 'tenantId' }
    })
    const summary = await refusal(
      exportUsageSummary(
        context(store),
        hook(),
        { ...WINDOW, groupBy: ['feature'] },
        'csv',
        undefined
      )
    )
    expect(summary.details).toEqual({ argument: 'tenantId' })
    const notObject = await refusal(
      exportWalletEntries(context(store), hook(), 'x', 'csv', undefined)
    )
    expect(notObject.details).toEqual({ argument: 'params' })
  })

  /** A signal aborted after the first page stops the collection: the second page is not read. */
  it('stops collecting when the signal aborts', async () => {
    const control = new AbortController()
    const rows = [entry('a'), entry('b'), entry('c')]
    const read = jest.fn((_ref: unknown, query: { limit: number }) => {
      control.abort()
      return Promise.resolve(rows.slice(0, query.limit))
    })
    const store: IAiTokensStore = { ...makeFullStore(), listEntriesAfter: read }
    const audit = hook()
    const refused = await refusal(
      exportWalletEntries(
        context(store),
        audit,
        { ...WALLET, signal: control.signal },
        'csv',
        undefined
      )
    )
    expect(refused.code).toBe('AI_TOKENS_STORE_UNAVAILABLE')
    expect(read).toHaveBeenCalledTimes(1)
    expect(audit).not.toHaveBeenCalled()
  })

  /** A store that fails mid-collection is a typed failure, and nothing is recorded. */
  it('turns a failure of the store into a typed refusal', async () => {
    let calls = 0
    const read = jest.fn(() => {
      calls += 1
      return calls === 1
        ? Promise.resolve([entry('a'), entry('b'), entry('c')])
        : Promise.reject(new Error('driver detail'))
    })
    const store: IAiTokensStore = { ...makeFullStore(), listEntriesAfter: read }
    const audit = hook()
    const refused = await refusal(
      exportWalletEntries(context(store), audit, WALLET, 'csv', undefined)
    )
    expect(refused).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'failed' }
    })
    expect(audit).not.toHaveBeenCalled()
  })

  /** A negative amount keeps its sign; a description that starts with a minus or an equals sign is guarded. */
  it('keeps the sign of an amount and guards a description', async () => {
    const { store } = entriesStore([
      entry('d', { type: 'debit', amountNanoUsd: -500n, reason: '-x' }),
      entry('e', { reason: '=1+1' })
    ])
    const text = await drain(
      await exportWalletEntries(context(store), hook(), WALLET, 'csv', undefined)
    )
    const [debit, formula] = text.split('\r\n').slice(1)
    expect(debit?.split(',')[5]).toBe('-500')
    expect(debit?.split(',')[9]).toBe("'-x")
    expect(formula?.split(',')[9]).toBe("'=1+1")
  })

  /** A movement with usage fills the usage columns and never a prompt or completion text. */
  it('writes the usage columns of a movement', async () => {
    const withUsage: WalletEntryWithUsage = {
      ...entry('u'),
      usage: {
        recordId: 'r1',
        feature: 'chat',
        provider: 'openai',
        model: 'gpt-x',
        operation: 'chat',
        totalTokens: 42
      }
    }
    const { store } = entriesStore([withUsage])
    const text = await drain(
      await exportWalletEntries(context(store), hook(), WALLET, 'json', undefined)
    )
    const [row] = JSON.parse(text) as Record<string, unknown>[]
    expect(row).toMatchObject({
      usageRecordId: 'r1',
      usageFeature: 'chat',
      usageProvider: 'openai',
      usageModel: 'gpt-x',
      usageOperation: 'chat',
      usageTotalTokens: 42
    })
    expect(
      Object.keys(row ?? {}).filter((name) => /prompt|completion|content|text/i.test(name))
    ).toEqual([])
  })

  /** The balance, expiry and refund columns carry what the movement has, under their own names. */
  it('writes the balance, expiry and refund columns of a movement', async () => {
    const { store } = entriesStore([
      entry('b', {
        balanceAfterNanoUsd: 7_000_000_000n,
        expiresAt: new Date('2027-01-01T00:00:00.000Z'),
        refundsEntryId: 'e0'
      })
    ])
    const text = await drain(
      await exportWalletEntries(context(store), hook(), WALLET, 'json', undefined)
    )
    const [row] = JSON.parse(text) as Record<string, unknown>[]
    expect(row).toMatchObject({
      balanceAfterNanoUsd: '7000000000',
      balanceAfterCredits: '7000.000000',
      expiresAt: '2027-01-01T00:00:00.000Z',
      refundsEntryId: 'e0'
    })
  })

  /** An export with no row is `[]` as JSON, and the header alone as CSV. */
  it('writes an empty export', async () => {
    const { store } = entriesStore([])
    const json = await exportWalletEntries(context(store), hook(), WALLET, 'json', undefined)
    expect(await drain(json)).toBe('[]')
    const csv = await exportWalletEntries(context(store), hook(), WALLET, 'csv', undefined)
    expect(await drain(csv)).toBe(ENTRY_HEADER)
  })

  /** An amount above 2^53 is written exactly. */
  it('writes an amount above 2^53 exactly', async () => {
    const { store } = entriesStore([entry('big', { amountNanoUsd: 9_007_199_254_740_993n })])
    const text = await drain(
      await exportWalletEntries(context(store), hook(), WALLET, 'json', undefined)
    )
    expect(text).toContain('"amountNanoUsd":"9007199254740993"')
  })

  /** One failed delivery of the audit event does not reach a hook that rejects: the hook's own contract, so the export shows it is awaited once. */
  it('awaits the audit hook once before it returns the stream', async () => {
    const { store } = entriesStore([entry('a')])
    const order: string[] = []
    const audit = jest.fn(() => {
      order.push('audit')
      return Promise.resolve()
    })
    const stream = await exportWalletEntries(context(store), audit, WALLET, 'csv', undefined)
    order.push('stream')
    expect(order).toEqual(['audit', 'stream'])
    expect(stream.readable).toBe(true)
  })
})

describe('exportUsageSummary', () => {
  /** A store whose summary has three groups and a grand total. */
  function usageStore(groups: readonly UsageSummary[]): IAiTokensStore {
    return {
      ...makeFullStore(),
      summarize: jest.fn((_filter: unknown, by: string[]) =>
        Promise.resolve(by.length === 0 ? [group({})] : [...groups])
      )
    }
  }
  const ASK = { tenantId: 't1', ...WINDOW, groupBy: ['feature'] }

  /** One column for each dimension, then the totals, one row for each group, largest first. */
  it('writes a row for each group under its dimensions', async () => {
    const store = usageStore([
      group({ feature: 'a' }, { billedCostNanoUsd: 100n }),
      group({ feature: 'b' }, { billedCostNanoUsd: 300n })
    ])
    const audit = hook()
    const text = await drain(
      await exportUsageSummary(context(store), audit, ASK, 'csv', { actor: 'op' })
    )
    expect(text).toBe(
      'feature,calls,totalTokens,rawCostNanoUsd,surchargeNanoUsd,billedCostNanoUsd,cacheSavingsNanoUsd\r\n' +
        'b,2,300,1000,250,300,40\r\n' +
        'a,2,300,1000,250,100,40\r\n'
    )
    expect(audit).toHaveBeenCalledWith(
      'ai_tokens.admin.export',
      {
        export: 'usageSummary',
        tenantId: 't1',
        format: 'csv',
        rows: 2,
        from: '2026-01-01T00:00:00.000Z',
        to: '2026-02-01T00:00:00.000Z',
        groupBy: ['feature'],
        filters: {}
      },
      { actor: 'op' }
    )
  })

  /** A usage export with no scope records no `scope` key at all, not a key that holds nothing. */
  it('leaves the scope out of the event when none was given', async () => {
    const store = usageStore([group({ feature: 'a' })])
    const audit = hook()
    await exportUsageSummary(context(store), audit, ASK, 'csv', undefined)
    const details = (audit.mock.calls[0] as unknown[])[1] as Record<string, unknown>
    expect(Object.keys(details).sort()).toEqual([
      'export',
      'filters',
      'format',
      'from',
      'groupBy',
      'rows',
      'tenantId',
      'to'
    ])
  })

  /** The event says which slice was exported: the window, the dimensions, the scope and the filters. */
  it('records the scope and the filters of a usage export', async () => {
    const store = usageStore([group({ feature: 'a', model: 'm' })])
    const audit = hook()
    await exportUsageSummary(
      context(store),
      audit,
      {
        ...ASK,
        groupBy: ['feature', 'model'],
        scope: { type: 'team', id: 'x1' },
        filters: { provider: 'openai', isSystemCost: false }
      },
      'json',
      undefined
    )
    expect(audit).toHaveBeenCalledWith(
      'ai_tokens.admin.export',
      {
        export: 'usageSummary',
        tenantId: 't1',
        format: 'json',
        rows: 1,
        from: '2026-01-01T00:00:00.000Z',
        to: '2026-02-01T00:00:00.000Z',
        groupBy: ['feature', 'model'],
        scope: { type: 'team', id: 'x1' },
        filters: { provider: 'openai', isSystemCost: false }
      },
      undefined
    )
  })

  /** The export reads the groups once: the grand total of the summary is not asked for. */
  it('asks the store for the groups and not for a grand total', async () => {
    const summarize = jest.fn(() => Promise.resolve([group({ feature: 'a' })]))
    const store: IAiTokensStore = { ...makeFullStore(), summarize }
    await exportUsageSummary(context(store), hook(), ASK, 'csv', undefined)
    expect(summarize).toHaveBeenCalledTimes(1)
    expect(summarize).toHaveBeenCalledWith(expect.anything(), ['feature'], 1001)
  })

  /** Two dimensions give two text columns in the order asked for. */
  it('writes the dimensions in the order given', async () => {
    const store = usageStore([group({ model: 'm', feature: 'f' })])
    const text = await drain(
      await exportUsageSummary(
        context(store),
        hook(),
        { ...ASK, groupBy: ['model', 'feature'] },
        'csv',
        undefined
      )
    )
    expect(text.split('\r\n')[0]).toBe(
      'model,feature,calls,totalTokens,rawCostNanoUsd,surchargeNanoUsd,billedCostNanoUsd,cacheSavingsNanoUsd'
    )
    expect(text.split('\r\n')[1]).toBe('m,f,2,300,1000,250,1250,40')
  })

  /** A group value that starts as a formula is guarded; a value of a dimension a group lacks is empty. */
  it('guards a dimension value and leaves a missing one empty', async () => {
    const store = usageStore([group({ feature: '=cmd' }), group({})])
    const text = await drain(
      await exportUsageSummary(context(store), hook(), ASK, 'csv', undefined)
    )
    const [none, formula] = text.split('\r\n').slice(1)
    expect(formula?.startsWith("'=cmd,")).toBe(true)
    expect(none?.startsWith(',2,')).toBe(true)
  })

  /** An empty summary is `[]` as JSON and the header, with its dimensions, as CSV. */
  it('writes an empty summary', async () => {
    const store = usageStore([])
    expect(
      await drain(await exportUsageSummary(context(store), hook(), ASK, 'json', undefined))
    ).toBe('[]')
    expect(
      (await drain(await exportUsageSummary(context(store), hook(), ASK, 'csv', undefined))).split(
        '\r\n'
      )[0]
    ).toBe(
      'feature,calls,totalTokens,rawCostNanoUsd,surchargeNanoUsd,billedCostNanoUsd,cacheSavingsNanoUsd'
    )
  })

  /** A one-row JSON export is an array with that object, billed cost as exact text. */
  it('writes one row of JSON', async () => {
    const store = usageStore([
      group({ feature: 'a' }, { billedCostNanoUsd: 9_007_199_254_740_993n })
    ])
    const rows = JSON.parse(
      await drain(await exportUsageSummary(context(store), hook(), ASK, 'json', undefined))
    ) as unknown[]
    expect(rows).toEqual([
      {
        feature: 'a',
        calls: 2,
        totalTokens: 300,
        rawCostNanoUsd: '1000',
        surchargeNanoUsd: '250',
        billedCostNanoUsd: '9007199254740993',
        cacheSavingsNanoUsd: '40'
      }
    ])
  })

  /** More groups than the ceiling is refused before any stream and before the event. */
  it('refuses above the ceiling before the first byte', async () => {
    const store = usageStore([
      group({ feature: 'a' }),
      group({ feature: 'b' }),
      group({ feature: 'c' })
    ])
    const audit = hook()
    const refused = await refusal(
      exportUsageSummary(context(store, { maxExportRows: 2 }), audit, ASK, 'csv', undefined)
    )
    expect(refused).toMatchObject({
      code: 'AI_TOKENS_LIMIT_EXCEEDED',
      details: { argument: 'maxExportRows' }
    })
    expect(audit).not.toHaveBeenCalled()
  })

  /** More groups than one page holds are all written. */
  it('writes every group, not one page of them', async () => {
    const groups = ['a', 'b', 'c', 'd', 'e'].map((feature, index) =>
      group({ feature }, { billedCostNanoUsd: BigInt(1000 - index) })
    )
    const store = usageStore(groups)
    const rows = JSON.parse(
      await drain(await exportUsageSummary(context(store), hook(), ASK, 'json', undefined))
    ) as { feature: string }[]
    expect(rows.map((row) => row.feature)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  /** The groups of an export are one snapshot: a group that grows while the export runs is not lost between two pages. */
  it('reads the groups once, so a group that grows during the export is not omitted', async () => {
    const reads: UsageSummary[][] = [
      [
        group({ feature: 'a' }, { billedCostNanoUsd: 100n }),
        group({ feature: 'b' }, { billedCostNanoUsd: 90n })
      ],
      [
        group({ feature: 'a' }, { billedCostNanoUsd: 100n }),
        group({ feature: 'b' }, { billedCostNanoUsd: 110n })
      ]
    ]
    let grouped = 0
    const store: IAiTokensStore = {
      ...makeFullStore(),
      summarize: jest.fn((_filter: unknown, by: string[]) => {
        if (by.length === 0) return Promise.resolve([group({})])
        const answer = reads[Math.min(grouped, reads.length - 1)] ?? []
        grouped += 1
        return Promise.resolve([...answer])
      })
    }
    const rows = JSON.parse(
      await drain(
        await exportUsageSummary(
          context(store, { maxPageSize: 1, defaultPageSize: 1 }),
          hook(),
          { ...ASK, orderBy: 'billedCost' },
          'json',
          undefined
        )
      )
    ) as { feature: string }[]
    expect(rows.map((row) => row.feature).sort()).toEqual(['a', 'b'])
    expect(grouped).toBe(1)
  })

  /** Exactly the ceiling of rows, and exactly `maxGroups` groups, are written: the refusal starts one above. */
  it('writes as many groups as the ceilings allow', async () => {
    const store = usageStore([group({ feature: 'a' }), group({ feature: 'b' })])
    const rows = JSON.parse(
      await drain(
        await exportUsageSummary(
          context(store, { maxExportRows: 2, maxGroups: 2 }),
          hook(),
          ASK,
          'json',
          undefined
        )
      )
    ) as { feature: string }[]
    expect(rows).toHaveLength(2)
  })

  /** More groups than `maxGroups` is refused as the summary read refuses it, before any stream and before the event. */
  it('refuses more groups than maxGroups before the first byte', async () => {
    const store = usageStore([group({ feature: 'a' }), group({ feature: 'b' })])
    const audit = hook()
    const refused = await refusal(
      exportUsageSummary(context(store, { maxGroups: 1 }), audit, ASK, 'csv', undefined)
    )
    expect(refused).toMatchObject({
      code: 'AI_TOKENS_LIMIT_EXCEEDED',
      details: { argument: 'groupBy' }
    })
    expect(audit).not.toHaveBeenCalled()
  })

  /** A bad grouping, a missing tenant and a bad format are refused as the read refuses them. */
  it('refuses what the read refuses', async () => {
    const store = usageStore([])
    const grouping = await refusal(
      exportUsageSummary(context(store), hook(), { ...ASK, groupBy: ['nope'] }, 'csv', undefined)
    )
    expect(grouping.details).toEqual({ argument: 'groupBy' })
    const tenant = await refusal(
      exportUsageSummary(context(store), hook(), { ...ASK, tenantId: undefined }, 'csv', undefined)
    )
    expect(tenant.details).toEqual({ argument: 'tenantId' })
    const format = await refusal(exportUsageSummary(context(store), hook(), ASK, 'tsv', undefined))
    expect(format.details).toEqual({ argument: 'format' })
  })
})
