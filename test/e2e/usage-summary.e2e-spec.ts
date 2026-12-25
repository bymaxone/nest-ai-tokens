/**
 * @fileoverview E2E: `PrismaAiTokensStore.summarize` aggregates in SQL and returns what the in-memory path returns for
 * the same rows. Each case runs on a database whose session zone is UTC, west of it and east of it, because the day,
 * week and month keys read a timestamp column that holds a UTC wall clock and must not move with the session zone.
 * The planner check proves the feature-by-period query starts from a `("tenantId", …, "occurredAt")` index.
 * @layer test
 */

import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '@prisma/client'
import type {
  NewPriceVersion,
  NewUsageRecord,
  UsageSummary
} from '@bymax-one/nest-ai-tokens/shared'
import { PrismaAiTokensStore } from '@bymax-one/nest-ai-tokens/prisma'
import { usageSummarySql } from '../../src/prisma/usage-summary-sql'
import type { ReportGroupBy } from '../../src/server/interfaces/ledger-store.interface'
import { UsageReportService } from '../../src/server/services/usage-report.service'
import { usageRecord } from '../fakes/budget-fixtures'
import { startPostgres, type PostgresFixture } from './harness'
import { shippedMigrationSql } from './migration-files'

const ZONES = ['UTC', 'America/Sao_Paulo', 'Asia/Tokyo'] as const
const TENANT = 'summary-tenant'
const OTHER_TENANT = 'other-summary-tenant'
const WINDOW = {
  from: new Date('2026-06-01T00:00:00.000Z'),
  to: new Date('2026-07-01T00:00:00.000Z')
}

let pg: PostgresFixture
const clients: PrismaClient[] = []
let databases = 0

beforeAll(async () => {
  pg = await startPostgres()
}, 180_000)

afterAll(async () => {
  for (const client of clients) await client.$disconnect()
  await pg.stop()
})

/** Split the shipped migration into individual statements. */
function migrationStatements(): string[] {
  return shippedMigrationSql()
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0)
}

/** A client on a fresh database whose sessions use `zone`. */
async function clientInZone(zone: string): Promise<PrismaClient> {
  databases += 1
  const name = `sum_${String(databases)}_${zone.replace(/[^a-z]/gi, '_').toLowerCase()}`
  await pg.prisma.$executeRawUnsafe(`CREATE DATABASE "${name}"`)
  await pg.prisma.$executeRawUnsafe(`ALTER DATABASE "${name}" SET timezone TO '${zone}'`)
  const url = pg.url.replace(/\/[^/?]+(\?|$)/, `/${name}$1`)
  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) })
  clients.push(client)
  for (const statement of migrationStatements()) await client.$executeRawUnsafe(statement)
  return client
}

/** The record that comes after the price change, and still names the price row before it. */
function laterRecords(base: { tenantId: string; priceVersionId: string }): NewUsageRecord[] {
  return [
    usageRecord({
      ...base,
      idempotencyKey: 'r4',
      occurredAt: new Date('2026-06-25T12:00:00.000Z'),
      tags: ['alpha'],
      feature: 'chat',
      cacheReadTokens: 2_000_000,
      totalTokens: 2_000_100
    })
  ]
}

/** Records that differ in every grouped dimension, across a day, a week and a month edge, with and without a price. */
function seedRecords(priceVersionId: string): NewUsageRecord[] {
  const base = { tenantId: TENANT, priceVersionId }
  return [
    ...laterRecords(base),
    usageRecord({
      ...base,
      idempotencyKey: 'r1',
      occurredAt: new Date('2026-06-14T23:59:59.000Z'),
      tags: ['alpha', 'beta'],
      feature: 'chat',
      inputTokens: 1_000,
      cacheReadTokens: 999,
      totalTokens: 1_999,
      rawCostNanoUsd: 7n,
      surchargeNanoUsd: 1n,
      billedCostNanoUsd: 8n,
      beneficiary: { type: 'team', id: 't1' }
    }),
    usageRecord({
      ...base,
      idempotencyKey: 'r2',
      occurredAt: new Date('2026-06-15T00:00:00.000Z'),
      tags: ['beta'],
      feature: 'chat',
      model: 'gpt-5-mini',
      cacheReadTokens: 1_500_000,
      totalTokens: 1_500_100,
      rawCostNanoUsd: 9_007_199_254_740_993n,
      billedCostNanoUsd: 9_007_199_254_740_993n,
      systemCostCategory: 'infra',
      isSystemCost: true
    }),
    usageRecord({
      ...base,
      priceVersionId: null,
      idempotencyKey: 'r3',
      occurredAt: new Date('2026-06-30T23:30:00.000Z'),
      tags: [],
      feature: 'search',
      scope: { type: 'user', id: 'u2' },
      cacheReadTokens: 5_000,
      totalTokens: 5_100
    })
  ]
}

/** Rows of a second tenant inside the same window, with a feature and sizes of their own, that no summary of `TENANT` may count. */
function otherTenantRecords(priceVersionId: string): NewUsageRecord[] {
  const base = { tenantId: OTHER_TENANT, priceVersionId }
  return [
    usageRecord({
      ...base,
      idempotencyKey: 'b1',
      occurredAt: new Date('2026-06-10T12:00:00.000Z'),
      feature: 'other-tenant-feature',
      totalTokens: 7_777,
      rawCostNanoUsd: 5_000_000_000n,
      billedCostNanoUsd: 5_000_000_000n
    }),
    usageRecord({
      ...base,
      idempotencyKey: 'b2',
      occurredAt: new Date('2026-06-20T12:00:00.000Z'),
      feature: 'chat',
      tags: ['alpha'],
      totalTokens: 3_333,
      rawCostNanoUsd: 3_000_000_000n,
      billedCostNanoUsd: 3_000_000_000n
    })
  ]
}

/** Records exactly on the first and on the last instant of `WINDOW`, which both paths read as inside it. */
function edgeRecords(): NewUsageRecord[] {
  const base = { tenantId: TENANT, priceVersionId: null, feature: 'edge' }
  return [
    usageRecord({ ...base, idempotencyKey: 'e1', occurredAt: WINDOW.from, totalTokens: 11 }),
    usageRecord({ ...base, idempotencyKey: 'e2', occurredAt: WINDOW.to, totalTokens: 13 })
  ]
}

/** A store, and the price row the seeded records name. */
async function seededStore(zone: string): Promise<PrismaAiTokensStore> {
  const store = new PrismaAiTokensStore(await clientInZone(zone))
  const price = await store.upsertPrice({
    provider: 'openai',
    model: 'gpt-5',
    operation: 'chat',
    serviceTier: 'standard',
    inputNanoUsdPerMillion: 1_250_000_000n,
    cacheReadNanoUsdPerMillion: 125_000_000n,
    outputNanoUsdPerMillion: 10_000_000_000n,
    effectiveFrom: new Date(0)
  })
  await store.upsertPrice({
    provider: 'openai',
    model: 'gpt-5-mini',
    operation: 'chat',
    serviceTier: 'standard',
    inputNanoUsdPerMillion: 1_250_000_000n,
    cacheReadNanoUsdPerMillion: 125_000_000n,
    outputNanoUsdPerMillion: 10_000_000_000n,
    effectiveFrom: new Date(0)
  })
  // A price change inside the period: from the 20th the gpt-5 rates differ, and r4 (still naming the first price row) is rated by them.
  await store.upsertPrice({
    provider: 'openai',
    model: 'gpt-5',
    operation: 'chat',
    serviceTier: 'standard',
    inputNanoUsdPerMillion: 2_000_000_000n,
    cacheReadNanoUsdPerMillion: 500_000_000n,
    outputNanoUsdPerMillion: 10_000_000_000n,
    effectiveFrom: new Date('2026-06-20T00:00:00.000Z')
  })
  let hash = 0
  for (const record of [...seedRecords(price.id), ...otherTenantRecords(price.id)]) {
    hash += 1
    await store.append(record, `hash-${String(hash)}`)
  }
  return store
}

/** The same store with no `summarize`, so the report service aggregates in memory. */
function withoutSummarize(store: PrismaAiTokensStore): PrismaAiTokensStore {
  return new Proxy(store, {
    get: (target, key) => {
      if (key === 'summarize') return undefined
      const value: unknown = Reflect.get(target, key, target)
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value
    }
  })
}

/** A report service over the given ledger half of a store. */
function serviceOver(
  ledger: PrismaAiTokensStore,
  pricing: PrismaAiTokensStore
): UsageReportService {
  return new UsageReportService(ledger, pricing, {
    currency: 'USD',
    reporting: { maxExportRows: 1_000_000 }
  })
}

/** Summaries in a comparable order, with bigint read as text. */
function canonical(summaries: UsageSummary[]): string[] {
  return summaries
    .map((summary) =>
      JSON.stringify(summary, (_key, value: unknown) =>
        typeof value === 'bigint' ? value.toString() : value
      )
    )
    .sort()
}

describe.each(ZONES)('summarize on a database whose session zone is %s', (zone) => {
  const DIMENSIONS: ReportGroupBy[][] = [
    ['day'],
    ['week'],
    ['month'],
    ['feature'],
    ['provider'],
    ['model'],
    ['operation'],
    ['serviceTier'],
    ['scope'],
    ['beneficiary'],
    ['systemCostCategory'],
    ['tag'],
    ['scope', 'feature'],
    ['day', 'tag'],
    []
  ]

  /** Invariant: the SQL path and the in-memory path agree on every dimension, on keys and on every total. */
  it.each(DIMENSIONS)('matches the in-memory path for %j', async (...groupBy) => {
    const store = await seededStore(zone)
    const sql = await serviceOver(store, store).summarize({ tenantId: TENANT, ...WINDOW, groupBy })
    const memory = await serviceOver(withoutSummarize(store), store).summarize({
      tenantId: TENANT,
      ...WINDOW,
      groupBy
    })
    expect(canonical(sql)).toEqual(canonical(memory))
  })

  /** Invariant: a limit returns exactly that many groups, the first in key order, for a plain key and for `tag`, where one record is several groups. */
  it('returns exactly the limit when there are more groups than that', async () => {
    const store = await seededStore(zone)
    const filter = { tenantId: TENANT, ...WINDOW }
    const weeks = await store.summarize(filter, ['week'])
    expect(weeks.length).toBeGreaterThan(2)
    const firstTwo = await store.summarize(filter, ['week'], 2)
    expect(firstTwo.map((row) => row.group.week)).toEqual(
      weeks.slice(0, 2).map((r) => r.group.week)
    )
    const oneTag = await store.summarize(filter, ['tag'], 1)
    expect(oneTag.map((row) => row.group.tag)).toEqual(['alpha'])
    expect(await store.summarize(filter, ['tag'], 5)).toHaveLength(2)
    const [total] = await store.summarize(filter, [], 1)
    expect(total?.records).toBe((await store.summarize(filter, []))[0]?.records)
  })

  /** Invariant: a limit that is not a positive safe integer is refused as a store error and never reaches the database. */
  it('refuses a limit that is not a positive integer', async () => {
    const store = await seededStore(zone)
    const refused = await store.summarize({ tenantId: TENANT, ...WINDOW }, ['week'], 0).then(
      () => undefined,
      (error: unknown) => error
    )
    expect((refused as { getResponse: () => unknown }).getResponse()).toMatchObject({
      error: { code: 'AI_TOKENS_STORE_ERROR' }
    })
  })

  /** Invariant: tag fans out per tag, the week starts on Monday, and sums past 2^53 stay exact. */
  it('keeps the tag, week, savings and large-sum figures', async () => {
    const store = await seededStore(zone)
    const tags = await store.summarize({ tenantId: TENANT, ...WINDOW }, ['tag'])
    expect(tags.map((row) => [row.group.tag, row.records])).toEqual([
      ['alpha', 2],
      ['beta', 2]
    ])
    const weeks = await store.summarize({ tenantId: TENANT, ...WINDOW }, ['week'])
    expect(weeks.map((row) => row.group.week)).toEqual([
      '2026-06-08',
      '2026-06-15',
      '2026-06-22',
      '2026-06-29'
    ])
    const [total] = await store.summarize({ tenantId: TENANT, ...WINDOW }, [])
    expect(total?.rawCostNanoUsd).toBe(9_007_199_254_741_000n)
    // r1: 999 × 1.125e9 / 1e6 = 1_123_875 (truncated); r2: 1.5e6 × 1.125e9 / 1e6 = 1_687_500_000; r4, after the price change: 2e6 × 1.5e9 / 1e6 = 3_000_000_000; the unpriced r3 adds 0.
    expect(total?.cacheSavingsNanoUsd).toBe(1_123_875n + 1_687_500_000n + 3_000_000_000n)
  })

  /** Invariant: a second tenant's rows in the same window are in no summary of the first, on either path. */
  it('leaves a second tenant out of the summary on both paths', async () => {
    const store = await seededStore(zone)
    for (const ledger of [store, withoutSummarize(store)]) {
      const service = serviceOver(ledger, store)
      const [total] = await service.summarize({ tenantId: TENANT, ...WINDOW, groupBy: [] })
      expect(total?.records).toBe(4)
      expect(total?.totalTokens).toBe(2_000_100 + 1_999 + 1_500_100 + 5_100)
      const features = await service.summarize({
        tenantId: TENANT,
        ...WINDOW,
        groupBy: ['feature']
      })
      expect(features.map((row) => row.group.feature).sort()).toEqual(['chat', 'search'])
      const [other] = await service.summarize({ tenantId: OTHER_TENANT, ...WINDOW, groupBy: [] })
      expect(other?.records).toBe(2)
    }
  })

  /** Invariant: a row exactly on `from` and one exactly on `to` count on both paths, which agree on both ends. */
  it('agrees on rows exactly on the from and the to instants', async () => {
    const store = await seededStore(zone)
    let hash = 100
    for (const record of edgeRecords()) {
      hash += 1
      await store.append(record, `hash-${String(hash)}`)
    }
    for (const groupBy of [[], ['feature']] as ReportGroupBy[][]) {
      const sql = await serviceOver(store, store).summarize({
        tenantId: TENANT,
        ...WINDOW,
        groupBy
      })
      const memory = await serviceOver(withoutSummarize(store), store).summarize({
        tenantId: TENANT,
        ...WINDOW,
        groupBy
      })
      expect(canonical(sql)).toEqual(canonical(memory))
    }
    const [total] = await store.summarize({ tenantId: TENANT, ...WINDOW }, [])
    expect(total?.records).toBe(6)
    const [edge] = await store.summarize({ tenantId: TENANT, ...WINDOW, feature: 'edge' }, [])
    expect(edge?.totalTokens).toBe(24)
  })

  /** Invariant: a price replaced before it began (a zero-length row) never prices a record at its instant; the row in force does, on both paths. */
  it('prices a record at the instant of a replaced scheduled price by the row in force', async () => {
    const store = new PrismaAiTokensStore(await clientInZone(zone))
    const T = new Date('2026-06-10T00:00:00.000Z')
    const tuple = {
      provider: 'openai',
      model: 'gpt-5-replaced',
      operation: 'chat',
      serviceTier: 'standard',
      outputNanoUsdPerMillion: 10_000_000_000n
    } as const
    const rates = (input: bigint, cacheRead: bigint): NewPriceVersion => ({
      ...tuple,
      inputNanoUsdPerMillion: input,
      cacheReadNanoUsdPerMillion: cacheRead
    })
    const first = await store.upsertPrice({
      ...rates(1_000_000_000n, 100_000_000n),
      effectiveFrom: new Date(0)
    })
    // B is scheduled at T; C then starts earlier and replaces it, so B collapses to a zero-length row [T, T).
    await store.upsertPrice({ ...rates(9_000_000_000n, 1_000_000_000n), effectiveFrom: T })
    await store.upsertPrice({
      ...rates(2_000_000_000n, 200_000_000n),
      effectiveFrom: new Date('2026-06-05T00:00:00.000Z')
    })
    await store.append(
      usageRecord({
        tenantId: TENANT,
        priceVersionId: first.id,
        idempotencyKey: 'z1',
        occurredAt: T,
        model: 'gpt-5-replaced',
        feature: 'replaced',
        cacheReadTokens: 1_000_000,
        totalTokens: 1_000_000
      }),
      'hash-z1'
    )
    // C is in force at T: 1e6 × (2e9 − 2e8) / 1e6 = 1_800_000_000. B's rates would give 8_000_000_000.
    const filter = { tenantId: TENANT, ...WINDOW, feature: 'replaced' }
    const [viaSql] = await store.summarize(filter, [])
    expect(viaSql?.cacheSavingsNanoUsd).toBe(1_800_000_000n)
    const memory = await serviceOver(withoutSummarize(store), store).summarize({
      ...filter,
      groupBy: []
    })
    expect(memory[0]?.cacheSavingsNanoUsd).toBe(1_800_000_000n)
  })

  /** Invariant: nothing matching gives no row, grand total or group, and the two paths agree on it. */
  it('returns no row for an empty match on either path', async () => {
    const store = await seededStore(zone)
    const nothing = { tenantId: 'nobody', ...WINDOW }
    expect(await store.summarize(nothing, [])).toEqual([])
    expect(await store.summarize(nothing, ['day'])).toEqual([])
    for (const ledger of [store, withoutSummarize(store)]) {
      const service = serviceOver(ledger, store)
      expect(await service.summarize({ ...nothing, groupBy: [] })).toEqual([])
      expect(await service.summarize({ ...nothing, groupBy: ['feature'] })).toEqual([])
    }
  })
})

describe('the feature-by-period summary', () => {
  /** Invariant: the planner reads it through a `("tenantId", …, "occurredAt")` index. */
  it('is served by a tenant and time index', async () => {
    const client = await clientInZone('UTC')
    const statement = usageSummarySql({ tenantId: TENANT, ...WINDOW }, ['feature', 'month'])
    const plan = await client.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off')
      const rows = await tx.$queryRawUnsafe<Record<string, string>[]>(
        `EXPLAIN ${statement.text}`,
        ...statement.parameters
      )
      return rows.map((row) => row['QUERY PLAN']).join('\n')
    })
    expect(plan).toMatch(/ai_usage_records_tenantId_(feature_)?occurredAt_idx/)
  })
})
