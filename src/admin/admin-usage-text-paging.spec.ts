/**
 * @fileoverview A usage summary grouped by any text of a record pages past every group: the records are written through the metering service
 * with texts as long as a record may carry, the groups are summed from the ledger they were written to, and the real summary read pages them
 * one by one.
 * @layer test
 */

import type { IAiTokensStore } from '@bymax-one/nest-ai-tokens'
import { build } from '../../test/fakes/metering-harness'
import { context as meteringContext, normalized } from '../../test/fakes/metering-data'
import { makeFullStore } from '../../test/fakes/full-store'
import { UsageReportService } from '../server/services/usage-report.service'
import { MAX_RECORD_TEXT_LENGTH } from '../server/utils/argument-guards'
import { resolveAdminOptions } from './admin-options'
import type { AdminReadContext } from './admin-reads-common'
import { summarizeUsage } from './admin-usage-reads'

/** A text of the longest length a record may have that UTF-8 writes widest, told apart from its siblings by its last unit. */
const wide = (tag: string): string => '€'.repeat(MAX_RECORD_TEXT_LENGTH - 1) + tag

/** The texts one record is written under. */
interface Texts {
  feature: string
  model: string
  provider: string
  scopeId: string
}

/** Texts all at the longest length, the `n`th of a family told apart from the others by its last unit. */
function texts(_n: string, over: Partial<Texts> = {}): Texts {
  return {
    feature: wide('f'),
    model: wide('m'),
    provider: wide('p'),
    scopeId: wide('s'),
    ...over
  }
}

/** The context of a read over a store whose summaries are summed from `ledger`. */
async function readOver(records: readonly Texts[]): Promise<AdminReadContext> {
  const built = build({ strict: false })
  for (const [index, t] of records.entries()) {
    await built.service.record({
      context: meteringContext({
        feature: t.feature,
        scope: { type: 'user', id: t.scopeId },
        idempotencyKey: `k${String(index)}`
      }),
      usage: normalized({ provider: t.provider as 'openai', model: t.model })
    })
  }
  const reports = new UsageReportService(
    built.ledgerStore,
    built.pricingStore,
    { currency: 'USD', reporting: { maxExportRows: 10_000 } },
    () => undefined
  )
  const store = {
    ...makeFullStore(),
    summarize: (filter: object, by: string[]) =>
      reports.summarize({ ...filter, groupBy: by } as never)
  } as unknown as IAiTokensStore
  return {
    store,
    wallets: { enabled: false },
    bounds: resolveAdminOptions({ defaultPageSize: 1, maxPageSize: 5, timeoutMs: 10_000 }, 500)
  }
}

/** The window of the records, fixed so that every page asks the same question. */
const WINDOW = { from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) }

/** Every group of a summary, read one page at a time with a page size of one. */
async function pagedGroups(
  read: AdminReadContext,
  groupBy: string[]
): Promise<Record<string, string>[]> {
  const seen: Record<string, string>[] = []
  let cursor: string | null = null
  for (let page = 0; page < 20; page += 1) {
    const result: Awaited<ReturnType<typeof summarizeUsage>> = await summarizeUsage(read, {
      tenantId: 'tenant-1',
      ...WINDOW,
      groupBy,
      limit: 1,
      ...(cursor === null ? {} : { cursor })
    })
    seen.push(...result.items.map((item) => ({ ...item.group })))
    if (result.nextCursor === null) return seen
    cursor = result.nextCursor
  }
  throw new Error('the summary never ended')
}

describe('a usage summary grouped by a text of a record', () => {
  it.each([
    ['feature', (tag: string): Partial<Texts> => ({ feature: wide(tag) })],
    ['model', (tag: string): Partial<Texts> => ({ model: wide(tag) })],
    ['provider', (tag: string): Partial<Texts> => ({ provider: wide(tag) })]
  ])('pages past every group of %s', async (dimension, vary) => {
    const read = await readOver(['a', 'b', 'c'].map((tag) => texts(tag, vary(tag))))
    const groups = await pagedGroups(read, [dimension])
    expect(groups).toHaveLength(3)
    expect(new Set(groups.map((group) => group[dimension])).size).toBe(3)
  })

  it('pages past every group of scope', async () => {
    const read = await readOver(['a', 'b', 'c'].map((tag) => texts(tag, { scopeId: wide(tag) })))
    const groups = await pagedGroups(read, ['scope'])
    expect(groups).toHaveLength(3)
  })

  it('pages past every group of two texts at once', async () => {
    const read = await readOver(
      ['a', 'b', 'c'].map((tag) => texts(tag, { feature: wide(tag), model: wide(tag) }))
    )
    expect(await pagedGroups(read, ['feature', 'model'])).toHaveLength(3)
    expect(await pagedGroups(read, ['scope', 'feature'])).toHaveLength(3)
  })
})
