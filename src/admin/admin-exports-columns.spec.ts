/**
 * @fileoverview The totals a caller may choose for a usage export: the default file that does not change, the order and the names of a
 * list, a file without a cost, the refusals that write and audit nothing, and the ceilings and the escaping that a list does not change.
 * @layer test
 */

import type { Readable } from 'node:stream'
import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { IAiTokensStore, UsageSummary } from '@bymax-one/nest-ai-tokens'
import { destroyExportStreamsAfterEach } from '../../test/fakes/export-streams'
import { makeFullStore } from '../../test/fakes/full-store'
import {
  DEFAULT_EXPORT_BYTES,
  DEFAULT_EXPORT_GROUPS
} from '../../test/fakes/usage-export-default-bytes'
import { resolveAdminOptions } from './admin-options'
import type { AdminReadContext } from './admin-reads-common'
import { exportUsageSummary } from './admin-exports'
import { DEFAULT_USAGE_EXPORT_COLUMNS, USAGE_EXPORT_COLUMNS } from './admin-usage-columns'

destroyExportStreamsAfterEach()

const WINDOW = {
  from: new Date('2026-01-01T00:00:00.000Z'),
  to: new Date('2026-02-01T00:00:00.000Z')
}

/** A store whose summary is `groups`, the rows of a grouped read, and nothing for the grand total. */
function usageStore(groups: readonly UsageSummary[]): {
  store: IAiTokensStore
  summarize: jest.Mock
} {
  const summarize = jest.fn((_filter: unknown, by: string[]) =>
    Promise.resolve(by.length === 0 ? [] : [...groups])
  )
  return { store: { ...makeFullStore(), summarize }, summarize }
}

/** The context of an export; a credit is worth `1_000_000` nano-USD, and wallets are on unless `wallets` is `false`. */
function context(
  store: IAiTokensStore,
  over: { maxExportRows?: number; maxConcurrentExports?: number; wallets?: boolean } = {}
): AdminReadContext {
  const { wallets = true, ...bounds } = over
  return {
    store,
    wallets: wallets
      ? { enabled: true, creditRateNanoUsd: 1_000_000n, overdraftNanoUsd: 0n, burnOrder: 'expiry' }
      : { enabled: false },
    bounds: resolveAdminOptions({ defaultPageSize: 2, maxPageSize: 2, ...bounds }, 500)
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

/** The code and details a promise is refused with. */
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

/** One group whose every total has a value of its own. */
function group(keys: Record<string, string>, over: Partial<UsageSummary> = {}): UsageSummary {
  return {
    group: keys,
    records: 7,
    totalTokens: 1_300,
    tokens: {
      input: 800,
      output: 500,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      reasoning: 0,
      audioIn: 0,
      audioOut: 0,
      imageIn: 0,
      imageOut: 0
    },
    rawCostNanoUsd: 1_234_567_891n,
    surchargeNanoUsd: 2_345_678_912n,
    billedCostNanoUsd: 3_456_789_123n,
    cacheSavingsNanoUsd: 4_567_891_234n,
    ...over
  }
}

const ASK = { tenantId: 't1', ...WINDOW, groupBy: ['feature'] }
const CHAT = group({ feature: 'chat' })

describe('the default file of a usage export', () => {
  const cases = Object.entries(DEFAULT_EXPORT_BYTES).map(([key, bytes]) => {
    const [wallets, dimensions, format] = key.split('/') as [string, string, 'csv' | 'json']
    return { key, bytes, wallets, dimensions: dimensions.split('+'), format }
  })

  /** The file the published package wrote for the same groups, byte for byte, with wallets on and off and with no group. */
  it.each(cases)('is as it has always been for $key', async ({ bytes, ...c }) => {
    const { store } = usageStore(c.wallets === 'empty' ? [] : DEFAULT_EXPORT_GROUPS)
    const ctx = context(store, { wallets: c.wallets === 'wallets-on' || c.wallets === 'empty' })
    const given = { ...ASK, groupBy: c.dimensions }
    expect(await drain(await exportUsageSummary(ctx, hook(), given, c.format, undefined))).toBe(
      bytes
    )
  })

  /** Asking for the six totals it has by default is asking for nothing. */
  it.each(cases)(
    'is the same when `columns` names its six totals: $key',
    async ({ bytes, ...c }) => {
      const { store } = usageStore(c.wallets === 'empty' ? [] : DEFAULT_EXPORT_GROUPS)
      const ctx = context(store, { wallets: c.wallets === 'wallets-on' || c.wallets === 'empty' })
      const given = { ...ASK, groupBy: c.dimensions, columns: [...DEFAULT_USAGE_EXPORT_COLUMNS] }
      expect(await drain(await exportUsageSummary(ctx, hook(), given, c.format, undefined))).toBe(
        bytes
      )
    }
  )

  it('has the six totals the export has always written, in their order', () => {
    expect(DEFAULT_USAGE_EXPORT_COLUMNS).toEqual([
      'calls',
      'totalTokens',
      'rawCostNanoUsd',
      'surchargeNanoUsd',
      'billedCostNanoUsd',
      'cacheSavingsNanoUsd'
    ])
  })
})

describe('the totals a caller chooses', () => {
  /** Every total has a value of its own in the fixture, so a column that reads another one's field is seen. */
  it('writes all nine, each from its own field, in the order given', async () => {
    const { store } = usageStore([CHAT])
    const columns = [...USAGE_EXPORT_COLUMNS].reverse()
    const csv = await drain(
      await exportUsageSummary(context(store), hook(), { ...ASK, columns }, 'csv', undefined)
    )
    expect(csv).toBe(
      'feature,cacheSavingsNanoUsd,billedCostCredits,billedCostNanoUsd,surchargeNanoUsd,rawCostNanoUsd,totalTokens,outputTokens,inputTokens,calls\r\n' +
        'chat,4567891234,3456.789123,3456789123,2345678912,1234567891,1300,500,800,7\r\n'
    )
  })

  it('writes the same names as the keys of the JSON, in the same order', async () => {
    const { store } = usageStore([CHAT])
    const columns = ['billedCostCredits', 'inputTokens', 'calls', 'outputTokens']
    const text = await drain(
      await exportUsageSummary(context(store), hook(), { ...ASK, columns }, 'json', undefined)
    )
    expect(text).toBe(
      '[{"feature":"chat","billedCostCredits":"3456.789123","inputTokens":800,"calls":7,"outputTokens":500}]'
    )
  })

  it('writes the dimensions first and the totals after them', async () => {
    const { store } = usageStore([group({ model: 'm1', feature: 'chat' })])
    const text = await drain(
      await exportUsageSummary(
        context(store),
        hook(),
        { ...ASK, groupBy: ['model', 'feature'], columns: ['outputTokens', 'calls'] },
        'csv',
        undefined
      )
    )
    expect(text).toBe('model,feature,outputTokens,calls\r\nm1,chat,500,7\r\n')
  })

  it('writes one total on its own', async () => {
    const { store } = usageStore([CHAT])
    const text = await drain(
      await exportUsageSummary(
        context(store),
        hook(),
        { ...ASK, columns: ['calls'] },
        'csv',
        undefined
      )
    )
    expect(text).toBe('feature,calls\r\nchat,7\r\n')
  })

  /** Wallets off, a credit has no value: the cell is empty in CSV and `null` in JSON, and the export still opens. */
  it('leaves the credits empty while wallets are off', async () => {
    const { store } = usageStore([CHAT])
    const ctx = context(store, { wallets: false })
    const given = { ...ASK, columns: ['calls', 'billedCostCredits'] }
    expect(await drain(await exportUsageSummary(ctx, hook(), given, 'csv', undefined))).toBe(
      'feature,calls,billedCostCredits\r\nchat,7,\r\n'
    )
    expect(await drain(await exportUsageSummary(ctx, hook(), given, 'json', undefined))).toBe(
      '[{"feature":"chat","calls":7,"billedCostCredits":null}]'
    )
  })

  it('writes the credits of a cost with the digits of the module', async () => {
    const { store } = usageStore([group({ feature: 'chat' }, { billedCostNanoUsd: 1_000_001n })])
    const text = await drain(
      await exportUsageSummary(
        context(store),
        hook(),
        { ...ASK, columns: ['billedCostCredits'] },
        'csv',
        undefined
      )
    )
    expect(text).toBe('feature,billedCostCredits\r\nchat,1.000001\r\n')
  })
})

describe('a file without a cost', () => {
  const COST_NAMES = [
    'rawCostNanoUsd',
    'surchargeNanoUsd',
    'billedCostNanoUsd',
    'billedCostCredits',
    'cacheSavingsNanoUsd'
  ]
  /** Each cost has a value that no other cell of the fixture has: not another cost, a count, a token total nor a name. */
  const COST_VALUES = ['1234567891', '2345678912', '3456789123', '3456.789123', '4567891234']

  it.each(['csv', 'json'] as const)(
    'writes none of the names or values of a cost in %s',
    async (format) => {
      const { store } = usageStore([CHAT, group({ feature: 'search' }, { records: 9 })])
      const audit = hook()
      const columns = ['calls', 'inputTokens', 'outputTokens', 'totalTokens']
      const text = await drain(
        await exportUsageSummary(context(store), audit, { ...ASK, columns }, format, {
          actor: 'op'
        })
      )
      for (const cost of [...COST_NAMES, ...COST_VALUES]) expect(text).not.toContain(cost)
      expect(JSON.stringify(audit.mock.calls)).not.toMatch(new RegExp(COST_NAMES.join('|')))
      for (const cost of COST_VALUES) expect(JSON.stringify(audit.mock.calls)).not.toContain(cost)
    }
  )

  /** The same assertions find the costs when they are asked for, so the test above does not pass on a file that was never going to have them. */
  it('finds every cost name and value when all are asked for', async () => {
    const { store } = usageStore([CHAT])
    const text = await drain(
      await exportUsageSummary(
        context(store),
        hook(),
        { ...ASK, columns: [...USAGE_EXPORT_COLUMNS] },
        'csv',
        undefined
      )
    )
    for (const cost of [...COST_NAMES, ...COST_VALUES]) expect(text).toContain(cost)
  })
})

describe('the audit event of an export with a list', () => {
  it('names the list the file was written with', async () => {
    const { store } = usageStore([CHAT])
    const audit = hook()
    await exportUsageSummary(
      context(store),
      audit,
      { ...ASK, columns: ['outputTokens', 'calls'] },
      'csv',
      { actor: 'op' }
    )
    expect(audit).toHaveBeenCalledTimes(1)
    expect(audit).toHaveBeenCalledWith(
      'ai_tokens.admin.export',
      {
        export: 'usageSummary',
        tenantId: 't1',
        format: 'csv',
        rows: 1,
        from: '2026-01-01T00:00:00.000Z',
        to: '2026-02-01T00:00:00.000Z',
        groupBy: ['feature'],
        columns: ['outputTokens', 'calls'],
        filters: {}
      },
      { actor: 'op' }
    )
  })

  /** Without a list the event is the one it has always been, with no `columns` key at all. */
  it('has no `columns` when the caller named none', async () => {
    const { store } = usageStore([CHAT])
    const audit = hook()
    await exportUsageSummary(context(store), audit, ASK, 'csv', { actor: 'op' })
    const event = audit.mock.calls.at(0)?.[1] ?? {}
    expect(Object.keys(event)).toEqual([
      'export',
      'tenantId',
      'format',
      'rows',
      'from',
      'to',
      'groupBy',
      'filters'
    ])
  })

  it('holds the list as it was when the call began, not as the host edits it', async () => {
    const { store } = usageStore([CHAT])
    const audit = hook()
    const columns = ['calls', 'outputTokens']
    const pending = exportUsageSummary(context(store), audit, { ...ASK, columns }, 'csv', undefined)
    columns.splice(0, 2, 'rawCostNanoUsd')
    expect(await drain(await pending)).toBe('feature,calls,outputTokens\r\nchat,7,500\r\n')
    expect(audit.mock.calls[0]?.[1]).toMatchObject({ columns: ['calls', 'outputTokens'] })
  })
})

describe('a list the export refuses', () => {
  /** Sparse and hostile lists: a hole reads as `undefined`, which names nothing. */
  const REFUSED: readonly [string, unknown][] = [
    ['text instead of a list', 'calls'],
    ['an object', { 0: 'calls' }],
    ['null', null],
    ['a number', 1],
    ['an empty list', []],
    ['a number in a list', ['calls', 1]],
    ['null in a list', [null]],
    ['an object in a list', [{ name: 'calls' }]],
    ['a hole in a list', new Array<unknown>(1).concat('calls')],
    ['a name no total has', ['calls', 'cost']],
    ['a name in other letters', ['Calls']],
    ['a dimension', ['feature']],
    ['a name twice', ['calls', 'inputTokens', 'calls']],
    ['more names than there are totals', [...USAGE_EXPORT_COLUMNS, 'calls']],
    ['a very long list of one name', Array.from({ length: 100_000 }, () => 'calls')]
  ]

  /** Nothing is written or audited, no store is read and the one slot stays free for the next export. */
  it.each(REFUSED)('refuses %s naming `columns`, and does nothing', async (_what, columns) => {
    const { store, summarize } = usageStore([CHAT])
    const audit = hook()
    const ctx = context(store, { maxConcurrentExports: 1 })
    expect(
      await refusal(exportUsageSummary(ctx, audit, { ...ASK, columns }, 'csv', { actor: 'op' }))
    ).toMatchObject({ code: 'AI_TOKENS_INVALID_QUERY', details: { argument: 'columns' } })
    expect(summarize).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
    const next = await exportUsageSummary(ctx, audit, ASK, 'csv', { actor: 'op' })
    expect(await drain(next)).toContain('chat')
  })

  it('refuses a list before it reads the tenant and the window, which this call leaves out', async () => {
    const { store } = usageStore([CHAT])
    const given = { groupBy: ['feature'], columns: [] }
    expect(
      await refusal(exportUsageSummary(context(store), hook(), given, 'csv', undefined))
    ).toMatchObject({
      code: 'AI_TOKENS_INVALID_QUERY',
      details: { argument: 'columns' }
    })
  })

  /** The bound is on the length, so a list that is too long is refused without reading one name of it. */
  it('refuses a list longer than the totals without reading a name of it', async () => {
    const { store } = usageStore([CHAT])
    let reads = 0
    const columns = new Proxy(
      Array.from({ length: 10 }, () => 'calls'),
      {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1
          return Reflect.get(target, key, receiver) as unknown
        }
      }
    )
    await refusal(exportUsageSummary(context(store), hook(), { ...ASK, columns }, 'csv', undefined))
    expect(reads).toBe(0)
  })

  /** The names are read by position, so an iterator the list carries is never run. */
  it('reads the names by position and never runs an iterator the list carries', async () => {
    const { store } = usageStore([CHAT])
    const iterator = jest.fn(() => {
      throw new Error('the list was iterated')
    })
    const columns = Object.assign(['calls'], { [Symbol.iterator]: iterator })
    const text = await drain(
      await exportUsageSummary(context(store), hook(), { ...ASK, columns }, 'csv', undefined)
    )
    expect(text).toBe('feature,calls\r\nchat,7\r\n')
    expect(iterator).not.toHaveBeenCalled()
  })

  it('treats a `columns` that is undefined as no list', async () => {
    const { store } = usageStore([CHAT])
    const text = await drain(
      await exportUsageSummary(
        context(store),
        hook(),
        { ...ASK, columns: undefined },
        'csv',
        undefined
      )
    )
    expect(text.split('\r\n')[0]).toBe(
      'feature,calls,totalTokens,rawCostNanoUsd,surchargeNanoUsd,billedCostNanoUsd,cacheSavingsNanoUsd'
    )
  })
})

describe('what a list does not change', () => {
  /** A text that starts as a formula in a spreadsheet is guarded in a dimension, whichever totals follow it. */
  it('guards a dimension that starts as a formula', async () => {
    const { store } = usageStore([group({ feature: '=cmd|calc' })])
    const text = await drain(
      await exportUsageSummary(
        context(store),
        hook(),
        { ...ASK, columns: ['calls'] },
        'csv',
        undefined
      )
    )
    expect(text).toBe("feature,calls\r\n'=cmd|calc,7\r\n")
  })

  it('refuses more groups than maxExportRows before the first byte, and records nothing', async () => {
    const { store } = usageStore([
      group({ feature: 'a' }),
      group({ feature: 'b' }),
      group({ feature: 'c' })
    ])
    const audit = hook()
    const ctx = context(store, { maxExportRows: 2 })
    expect(
      await refusal(
        exportUsageSummary(ctx, audit, { ...ASK, columns: ['calls'] }, 'csv', undefined)
      )
    ).toMatchObject({ code: 'AI_TOKENS_LIMIT_EXCEEDED', details: { argument: 'maxExportRows' } })
    expect(audit).not.toHaveBeenCalled()
  })

  it('writes exactly maxExportRows groups', async () => {
    const { store } = usageStore([group({ feature: 'a' }), group({ feature: 'b' })])
    const audit = hook()
    const ctx = context(store, { maxExportRows: 2 })
    const text = await drain(
      await exportUsageSummary(ctx, audit, { ...ASK, columns: ['calls'] }, 'csv', undefined)
    )
    expect(text).toBe('feature,calls\r\na,7\r\nb,7\r\n')
    expect(audit.mock.calls[0]?.[1]).toMatchObject({ rows: 2 })
  })
})
