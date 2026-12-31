/**
 * @fileoverview The names an admin read takes at the top level of its parameters: a name outside the list is refused, naming itself and not
 * its value, so a typo never reads as a member that is absent and never widens the answer; and a read consumes every name its list has and none it lacks.
 * @layer test
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { AiTokensAdminAudit } from '@bymax-one/nest-ai-tokens'
import { makeFullStore } from '../../test/fakes/full-store'
import { exportUsageSummary, exportWalletEntries } from './admin-exports'
import { ADMIN_MEMBERS } from './admin-members'
import type { AdminRead } from './admin-members'
import { resolveAdminOptions } from './admin-options'
import type { AdminReadContext } from './admin-reads-common'
import { getBudget, listBudgets } from './admin-budget-reads'
import { listPrices } from './admin-price-reads'
import { getUsageRecord, summarizeUsage, summarizeUsageSnapshot } from './admin-usage-reads'
import { listWalletEntries, listWallets, listWalletsAcrossTenants } from './admin-wallet-reads'
import { getWalletSummary } from './admin-wallet-summary'
import { readParams } from './admin-validation'
import { destroyExportStreamsAfterEach } from '../../test/fakes/export-streams'

destroyExportStreamsAfterEach()

const FROM = '2026-01-01T00:00:00.000Z'
const TO = '2026-02-01T00:00:00.000Z'

/** A context over a store whose four halves are live, with wallets and budgets on. */
function context(): AdminReadContext {
  return {
    store: { ...makeFullStore(), summarize: () => Promise.resolve([]) },
    wallets: {
      enabled: true,
      creditRateNanoUsd: 1_000_000n,
      overdraftNanoUsd: 0n,
      burnOrder: 'expiry'
    },
    budgets: { enabled: true, defaultPolicy: 'block', alertThresholds: [], failClosed: true },
    bounds: resolveAdminOptions({ defaultPageSize: 2, maxPageSize: 5 }, 500)
  }
}

/** The code and details of the refusal a promise rejects with, or `undefined` when it does not reject with one. */
async function refusal(
  promise: Promise<unknown>
): Promise<{ code: string; details: Record<string, unknown> } | undefined> {
  try {
    await promise
  } catch (error) {
    if (!(error instanceof AiTokensException)) return undefined
    const body = error.getResponse() as {
      error: { code: string; details: Record<string, unknown> }
    }
    return { code: body.error.code, details: body.error.details }
  }
  return undefined
}

/** A value of the right shape for each member, so a read goes as far as it can. */
const VALUES: Readonly<Record<string, unknown>> = {
  tenantId: 't1',
  owner: { type: 'user', id: 'u1' },
  ownerType: 'user',
  period: { from: new Date(FROM), to: new Date(TO) },
  from: new Date(FROM),
  to: new Date(TO),
  expiringWithinMs: 1000,
  kinds: ['grant'],
  order: 'desc',
  scope: { type: 'user', id: 'u1' },
  groupBy: ['feature'],
  columns: ['calls'],
  filters: { feature: 'chat' },
  orderBy: 'calls',
  recordId: 'r1',
  budgetId: 'b1',
  scopeType: 'user',
  scopeId: 'u1',
  feature: 'chat',
  includeExpired: false,
  provider: 'openai',
  modelPrefix: 'gpt',
  operation: 'chat',
  serviceTier: 'standard',
  at: new Date(TO),
  includeScheduled: false,
  limit: 2
}

/** The parameters of a read with every member it takes. */
function full(read: AdminRead): Record<string, unknown> {
  return Object.fromEntries(
    ADMIN_MEMBERS[read].flatMap((name) => (name in VALUES ? [[name, VALUES[name]]] : []))
  )
}

const NOOP_AUDIT: AiTokensAdminAudit = () => Promise.resolve()

/** The two names an export accepts and never uses: it returns every row, so it has no page to cut or to resume. */
const EXPORT_UNUSED: readonly string[] = ['limit', 'cursor']

/** Every read that takes a list, how it is called, and the list it takes. */
const READS: readonly (readonly [string, AdminRead, (given: unknown) => Promise<unknown>])[] = [
  ['listWalletEntries', 'walletEntries', (g) => listWalletEntries(context(), g)],
  ['listWallets', 'wallets', (g) => listWallets(context(), g)],
  [
    'listWalletsAcrossTenants',
    'walletsAcrossTenants',
    (g) => listWalletsAcrossTenants(context(), g)
  ],
  ['getWalletSummary', 'walletSummary', (g) => getWalletSummary(context(), g)],
  ['summarizeUsage', 'usageSummary', (g) => summarizeUsage(context(), g)],
  ['summarizeUsageSnapshot', 'usageSummary', (g) => summarizeUsageSnapshot(context(), g)],
  ['getUsageRecord', 'usageRecord', (g) => getUsageRecord(context(), g)],
  ['listBudgets', 'budgets', (g) => listBudgets(context(), g)],
  ['getBudget', 'budget', (g) => getBudget(context(), g)],
  ['listPrices', 'prices', (g) => listPrices(context(), g)],
  [
    'exportWalletEntries',
    'walletEntries',
    (g) => exportWalletEntries(context(), NOOP_AUDIT, g, 'csv', { actor: 'a' })
  ],
  [
    'exportUsageSummary',
    'usageExport',
    (g) => exportUsageSummary(context(), NOOP_AUDIT, g, 'csv', { actor: 'a' })
  ]
]

describe('an unknown member of the parameters', () => {
  it.each(READS)('%s refuses a name its list lacks, naming the name', async (_n, read, call) => {
    expect(await refusal(call({ ...full(read), kinnd: 'x' }))).toEqual({
      code: 'AI_TOKENS_INVALID_QUERY',
      details: { argument: 'kinnd' }
    })
  })

  it.each(READS)('%s does not repeat the value of a refused member', async (_n, read, call) => {
    const seen = await refusal(call({ ...full(read), extra: 'SECRET-VALUE' }))
    expect(JSON.stringify(seen)).not.toContain('SECRET-VALUE')
  })

  it.each([
    ['kind', 'a wallet read', 'walletEntries', (g: unknown) => listWalletEntries(context(), g)],
    [
      'kind',
      'a wallet export',
      'walletEntries',
      (g: unknown) => exportWalletEntries(context(), NOOP_AUDIT, g, 'csv', { actor: 'a' })
    ],
    ['filter', 'a usage read', 'usageSummary', (g: unknown) => summarizeUsage(context(), g)],
    [
      'filter',
      'a usage export',
      'usageExport',
      (g: unknown) => exportUsageSummary(context(), NOOP_AUDIT, g, 'csv', { actor: 'a' })
    ]
  ] as const)('refuses `%s` on %s, which would widen the answer', async (typo, _w, read, call) => {
    expect(await refusal(call({ ...full(read), [typo]: ['grant'] }))).toEqual({
      code: 'AI_TOKENS_INVALID_QUERY',
      details: { argument: typo }
    })
  })

  it('refuses `columns` on the usage read, which writes no file to choose the columns of', async () => {
    expect(
      await refusal(summarizeUsage(context(), { ...full('usageSummary'), columns: ['calls'] }))
    ).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', details: { argument: 'columns' } })
  })

  it('refuses a tenant on the read across tenants, which reads every tenant', async () => {
    expect(await refusal(listWalletsAcrossTenants(context(), { tenantId: 't1' }))).toEqual({
      code: 'AI_TOKENS_INVALID_QUERY',
      details: { argument: 'tenantId' }
    })
  })

  it.each([
    ['owner', 'listWallets', (g: unknown) => listWallets(context(), g), 'wallets'],
    ['scope', 'listWalletEntries', (g: unknown) => listWalletEntries(context(), g), 'walletEntries']
  ] as const)(
    'refuses `%s` on %s, a name the read does not take',
    async (name, _read, call, list) => {
      expect(await refusal(call({ ...full(list), [name]: { type: 'user', id: 'u1' } }))).toEqual({
        code: 'AI_TOKENS_INVALID_QUERY',
        details: { argument: name }
      })
    }
  )

  it('refuses a tenant on the price read, which belongs to no tenant', async () => {
    expect(await refusal(listPrices(context(), { tenantId: 't1' }))).toEqual({
      code: 'AI_TOKENS_INVALID_QUERY',
      details: { argument: 'tenantId' }
    })
  })

  it('refuses a misspelled or an extra member of the period', async () => {
    const base = { tenantId: 't1', owner: { type: 'user', id: 'u1' } }
    expect(
      await refusal(
        getWalletSummary(context(), { ...base, period: { form: new Date(FROM), to: new Date(TO) } })
      )
    ).toMatchObject({
      code: 'AI_TOKENS_INVALID_QUERY'
    })
    expect(
      await refusal(
        getWalletSummary(context(), {
          ...base,
          period: { from: new Date(FROM), to: new Date(TO), extra: 1 }
        })
      )
    ).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', details: { argument: 'extra' } })
  })

  it.each([
    ['a control character', 'a\nb'],
    ['a format character', 'a\u202Eb'],
    ['a zero-width space', 'a\u200Bb'],
    ['a line separator', 'a\u2028b'],
    ['a paragraph separator', 'a\u2029b'],
    ['a cut surrogate pair', `${'x'.repeat(63)}\u{1F600}`]
  ])('names `params` for a name with %s', (_what, name) => {
    let argument: unknown
    try {
      readParams({ [name]: 1 }, ['a'])
    } catch (error) {
      const body = (error as AiTokensException).getResponse() as {
        error: { details: { argument: string } }
      }
      argument = body.error.details.argument
    }
    expect(argument).toBe('params')
  })

  it('cuts the name to 64 characters and leaves out a name with a control character', () => {
    const cut = (): unknown => readParams({ ['x'.repeat(200)]: 1 }, ['a'])
    expect(cut).toThrow()
    try {
      cut()
    } catch (error) {
      const body = (error as AiTokensException).getResponse() as {
        error: { details: { argument: string } }
      }
      expect(body.error.details.argument).toBe('x'.repeat(64))
    }
    try {
      readParams({ 'bad\nname': 1 }, ['a'])
    } catch (error) {
      const body = (error as AiTokensException).getResponse() as {
        error: { details: { argument: string } }
      }
      expect(body.error.details.argument).toBe('params')
    }
  })

  it('looks only at the own members, as the filters do', async () => {
    const inherited = Object.create({ kinnd: 'x' }) as Record<string, unknown>
    Object.assign(inherited, full('prices'))
    expect(await refusal(listPrices(context(), inherited))).toMatchObject({
      code: 'AI_TOKENS_NOT_SUPPORTED'
    })
  })
})

describe('the lists of members', () => {
  it.each(READS)(
    '%s consumes every name its list has and none it lacks',
    async (name, read, call) => {
      const asked = new Set<string>()
      const target = full(read)
      const spy = new Proxy(target, {
        get(object, key, receiver) {
          if (typeof key === 'string') asked.add(key)
          return Reflect.get(object, key, receiver) as unknown
        }
      })
      await call(spy).catch(() => undefined)
      const listed: readonly string[] = ADMIN_MEMBERS[read]
      expect([...asked].filter((name) => !listed.includes(name))).toEqual([])
      const unused = name.startsWith('export') ? EXPORT_UNUSED : []
      expect(
        listed.filter((name) => name in VALUES && !asked.has(name) && !unused.includes(name))
      ).toEqual([])
    }
  )
})

describe('an unknown name inside an owner or a scope', () => {
  const OWNER = { type: 'user', id: 'u1' }
  const SCOPE = { type: 'team', id: 'a' }
  it.each([
    [
      'owner',
      'a wallet read',
      (o: unknown) => listWalletEntries(context(), { tenantId: 't1', owner: o })
    ],
    [
      'owner',
      'a wallet export',
      (o: unknown) =>
        exportWalletEntries(context(), NOOP_AUDIT, { tenantId: 't1', owner: o }, 'csv', {
          actor: 'a'
        })
    ],
    [
      'scope',
      'a usage read',
      (o: unknown) => summarizeUsage(context(), { ...full('usageSummary'), scope: o })
    ],
    [
      'scope',
      'a usage export',
      (o: unknown) =>
        exportUsageSummary(context(), NOOP_AUDIT, { ...full('usageSummary'), scope: o }, 'csv', {
          actor: 'a'
        })
    ]
  ] as const)(
    'refuses an extra name in the %s of %s, a name the read does not take',
    async (name, _w, call) => {
      const base = name === 'owner' ? OWNER : SCOPE
      expect(await refusal(call({ ...base, feature: 'chat' }))).toEqual({
        code: 'AI_TOKENS_INVALID_QUERY',
        details: { argument: name }
      })
    }
  )
})

describe('an unknown name in the options of an export', () => {
  it('hands the name on, so the audit hook can refuse it', async () => {
    const heard: unknown[] = []
    await exportUsageSummary(
      context(),
      (_action, _details, options) => {
        heard.push(options)
        return Promise.resolve()
      },
      full('usageSummary'),
      'csv',
      { actorId: 'u1' }
    )
    expect(heard).toEqual([expect.objectContaining({ actorId: 'u1' })])
  })
})
