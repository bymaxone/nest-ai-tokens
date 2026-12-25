/**
 * @fileoverview The usage reads of the admin layer: a summary of one tenant's usage grouped by one or two dimensions, and one usage record.
 * A read never writes and never falls back to another store method when one is missing. A summary needs both ends of its window, so that
 * no read aggregates the whole ledger; it refuses, and does not cut, a result that holds more groups than `maxGroups`.
 * The read asks the store for at most `maxGroups + 1` groups and refuses when it gets more than `maxGroups`; it holds no more than that only when the store honours the limit, since a store that ignores it answers every group before the refusal.
 * Known limit: the limit bounds the groups the store returns; the database may still read every matching record, so the filter, the window
 * and the time limit are what bound the scan.
 * @layer admin
 */

import { settled } from '@bymax-one/nest-ai-tokens'
import { ADMIN_MEMBERS } from './admin-members'
import type { IAiTokensStore, LedgerFilter, UsageSummary } from '@bymax-one/nest-ai-tokens'
import { decodeCursor, encodeCursor, invalidCursor, queryId } from './admin-cursor'
import { bounded, creditFormatOf, foreignRow, requireMethod } from './admin-reads-common'
import type { AdminReadContext } from './admin-reads-common'
import { groupBy, orderBy, usageFilters, usageScope } from './admin-usage-query'
import type { UsageDimension, UsageFilters, UsageMeasure } from './admin-usage-query'
import { groupView, recordView, totalsView } from './admin-usage-views'
import {
  abortSignal,
  beforeEnd,
  exceeded,
  pageLimit,
  readParams,
  text,
  window
} from './admin-validation'
import type { UsageGroupView, UsageRecordView, UsageSummaryPage } from './admin-views.types'

/** The default a record counts under when a caller names no status: the ledger's own report default. */
const REPORTED_STATUS = ['posted', 'reversed'] as const

/** Where a group stands in the order: its measure and its key. */
interface Position {
  readonly key: readonly string[]
  readonly measure: bigint
}

interface Ranked extends Position {
  readonly row: UsageSummary
}

function measureOf(row: UsageSummary, measure: UsageMeasure): bigint {
  if (measure === 'billedCost') return row.billedCostNanoUsd
  return BigInt(measure === 'calls' ? row.records : row.totalTokens)
}

/** The order of two groups: the larger measure first, and for an equal measure the smaller key first. */
function compareRanked(left: Position, right: Position): number {
  if (left.measure > right.measure) return -1
  if (left.measure < right.measure) return 1
  for (const [index, value] of left.key.entries()) {
    const other = String(right.key[index])
    if (value < other) return -1
    if (value > other) return 1
  }
  return 0
}

function rank(
  rows: readonly UsageSummary[],
  dimensions: readonly UsageDimension[],
  measure: UsageMeasure
): Ranked[] {
  return rows
    .map((row) => ({
      row,
      key: dimensions.map((dimension) => row.group[dimension] ?? ''),
      measure: measureOf(row, measure)
    }))
    .sort(compareRanked)
}

function positionOf(entry: Position): string[] {
  return [entry.measure.toString(), ...entry.key]
}

/** A measure as {@link positionOf} writes it: a whole number without a plus sign, a leading zero or a negative zero, and below zero when a compensation has no original in the window. */
const MEASURE_TEXT = /^(0|-?[1-9][0-9]*)$/

/** The position a cursor holds: where the last item of the previous page stood. */
function entryAt(position: readonly string[], dimensions: readonly UsageDimension[]): Position {
  const [measure, ...key] = position
  if (measure === undefined || !MEASURE_TEXT.test(measure) || key.length !== dimensions.length) {
    throw invalidCursor()
  }
  return { key, measure: BigInt(measure) }
}

interface SummaryQuery {
  readonly tenantId: string
  readonly filter: LedgerFilter
  readonly dimensions: UsageDimension[]
  readonly measure: UsageMeasure
  readonly limit: number
  readonly signal: AbortSignal | undefined
  readonly id: string
  readonly cursor: unknown
}

function ledgerFilter(
  tenantId: string,
  scope: ReturnType<typeof usageScope>,
  period: { readonly from: Date; readonly to: Date },
  filters: UsageFilters
): LedgerFilter {
  return {
    tenantId,
    ...(scope === undefined ? {} : { scope }),
    ...filters,
    status: [...REPORTED_STATUS],
    from: period.from,
    to: beforeEnd(period.to)
  }
}

function summaryQuery(context: AdminReadContext, given: unknown): SummaryQuery {
  const input = readParams(given, ADMIN_MEMBERS.usageSummary)
  const tenantId = text('tenantId', input.tenantId)
  const scope = usageScope(input.scope)
  const period = window(input.from, input.to, context.bounds)
  const dimensions = groupBy(input.groupBy)
  const filters = usageFilters(input.filters)
  const measure = orderBy(input.orderBy)
  const limit = pageLimit(input.limit, context.bounds)
  const signal = abortSignal(input.signal)
  const id = queryId({
    read: 'usageSummary',
    tenantId,
    scope,
    from: period.from.toISOString(),
    to: period.to.toISOString(),
    groupBy: dimensions,
    filters,
    orderBy: measure
  })
  return {
    tenantId,
    filter: ledgerFilter(tenantId, scope, period, filters),
    dimensions,
    measure,
    limit,
    signal,
    id,
    cursor: input.cursor
  }
}

/** The entries after the cursor, or all of them when there is none. */
function after(ranked: readonly Ranked[], query: SummaryQuery): Ranked[] {
  if (query.cursor === undefined) return [...ranked]
  const last = entryAt(decodeCursor(query.cursor, query.id), query.dimensions)
  return ranked.filter((entry) => compareRanked(entry, last) > 0)
}

type Summarize = NonNullable<IAiTokensStore['summarize']>

interface Answer {
  readonly ranked: Ranked[]
  readonly total: UsageSummary | undefined
}

/**
 * Every group the store answers, ranked, asking for one group more than `maxGroups` so that the refusal needs no more than that. A store that
 * ignores the limit answers every group and is refused by the same count. A figure or a list that is not what the port promises fails inside
 * the bound of the read, and is a store failure.
 */
async function groupsOf(
  context: AdminReadContext,
  summarize: Summarize,
  query: SummaryQuery
): Promise<Ranked[]> {
  const { maxGroups } = context.bounds
  const rows = await settled(summarize(query.filter, query.dimensions, maxGroups + 1))
  if (rows.length > maxGroups) throw exceeded('groupBy')
  return rank(rows, query.dimensions, query.measure)
}

/** What the store answers: every group ranked, and the grand-total row. */
async function answer(
  context: AdminReadContext,
  summarize: Summarize,
  query: SummaryQuery,
  stop: AbortSignal
): Promise<Answer> {
  const ranked = await groupsOf(context, summarize, query)
  stop.throwIfAborted()
  const totals = await settled(summarize(query.filter, []))
  return { ranked, total: totals[0] }
}

/**
 * One page of the usage of one tenant in a window, grouped by one or two dimensions and ordered by a measure, largest first. The totals
 * are those of the whole filter and not of the page. The store is asked for at most `maxGroups + 1` groups; the read holds no more only when the store honours that limit.
 * Known limit: that bounds the groups returned, not what the database reads, which may be every matching record.
 *
 * @param context The context of the read.
 * @param given `tenantId`, `from`, `to`, `groupBy`, and optionally `scope`, `filters`, `orderBy`, `limit`, `cursor` and `signal`.
 * @returns The page and the totals.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY`, `AI_TOKENS_LIMIT_EXCEEDED` for a window or a page above its bound or for more
 * groups than `maxGroups`, `AI_TOKENS_NOT_SUPPORTED` for a store without `summarize`, or `AI_TOKENS_STORE_UNAVAILABLE`.
 */
export async function summarizeUsage(
  context: AdminReadContext,
  given: unknown
): Promise<UsageSummaryPage> {
  const query = summaryQuery(context, given)
  const summarize = requireMethod(context.store, 'summarize')
  return bounded(context, query.signal, async (stop) =>
    pageOf(context, query, await answer(context, summarize, query, stop))
  )
}

/**
 * Every group of a usage summary from one read of the store, ranked as the pages are. The export reads this and not the pages: each page
 * computes the groups again, so a group that grows between two pages can move before the cursor of the second and be lost.
 *
 * @param context The context of the read.
 * @param given As {@link summarizeUsage}; its `limit` and `cursor` are not used.
 * @returns Every group, largest first.
 * @throws {AiTokensException} As {@link summarizeUsage}.
 */
export async function summarizeUsageSnapshot(
  context: AdminReadContext,
  given: unknown
): Promise<UsageGroupView[]> {
  const query = summaryQuery(context, {
    ...readParams(given, ADMIN_MEMBERS.usageSummary),
    limit: undefined,
    cursor: undefined
  })
  const summarize = requireMethod(context.store, 'summarize')
  return bounded(context, query.signal, async () => {
    const ranked = await groupsOf(context, summarize, query)
    return ranked.map((entry) =>
      groupView(entry.row, entry.key, query.dimensions, creditFormatOf(context))
    )
  })
}

/** The page of an answer: what the views cannot map is a store failure, because this runs inside the bound of the read. */
function pageOf(
  context: AdminReadContext,
  query: SummaryQuery,
  { ranked, total }: Answer
): UsageSummaryPage {
  const format = creditFormatOf(context)
  const rest = after(ranked, query)
  const page = rest.slice(0, query.limit)
  const last = page[page.length - 1]
  const items: UsageGroupView[] = page.map((entry) =>
    groupView(entry.row, entry.key, query.dimensions, format)
  )
  return {
    items,
    nextCursor:
      rest.length > query.limit && last !== undefined
        ? encodeCursor(query.id, positionOf(last))
        : null,
    totals: totalsView(total, format)
  }
}

/**
 * One usage record of one tenant.
 *
 * @param context The context of the read.
 * @param given `tenantId`, `recordId`, and optionally `signal`.
 * @returns The record, or `null` when the tenant has no such record. The id of another tenant's record gives `null`, never that record.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY`, `AI_TOKENS_NOT_SUPPORTED` for a store without `findByIdForTenant`, or
 * `AI_TOKENS_STORE_UNAVAILABLE`, which includes a store that answered with a record of another tenant.
 */
export async function getUsageRecord(
  context: AdminReadContext,
  given: unknown
): Promise<UsageRecordView | null> {
  const input = readParams(given, ADMIN_MEMBERS.usageRecord)
  const tenantId = text('tenantId', input.tenantId)
  const recordId = text('recordId', input.recordId)
  const signal = abortSignal(input.signal)
  const find = requireMethod(context.store, 'findByIdForTenant')
  return bounded(context, signal, async () => {
    const record = await settled(find(tenantId, recordId))
    if (record === null) return null
    if (record.tenantId !== tenantId) throw foreignRow()
    return recordView(record)
  })
}
