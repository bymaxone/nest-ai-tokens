/**
 * @fileoverview The two exports of the admin plane: the movements of one wallet and one usage summary, as CSV or JSON. An export reads
 * its rows through the same reads as a screen, with the same checks of the tenant, the window and the time limit, collects them up to
 * `maxExportRows` and refuses before the first byte when there are more. It keeps each page it reads as the values of its cells, in one
 * buffer, and parses one page at a time when the stream is read. It takes one of `maxConcurrentExports` slots before the first store
 * read, and records one audit event, after the row check passes.
 * @layer admin
 */

import { Readable } from 'node:stream'
import type { AiTokensAdminAudit } from '@bymax-one/nest-ai-tokens'
import { ADMIN_MEMBERS } from './admin-members'
import { groupBy, oneOf, usageFilters, usageScope } from './admin-usage-query'
import { exceeded, kinds, owner, range, readParams, text, window } from './admin-validation'
import { holdSlot, slotsOf } from './admin-export-slots'
import { requireWallets } from './admin-reads-common'
import type { AdminReadContext } from './admin-reads-common'
import { EXPORT_FORMATS, holdPage, serializeHeld } from '../shared/utils/export-format'
import type { Cell, Column, ExportFormat } from '../shared/utils/export-format'
import { summarizeUsageSnapshot } from './admin-usage-reads'
import { listWalletEntries } from './admin-wallet-reads'
import type { AdminPage, UsageGroupView, WalletEntryView } from './admin-views.types'

/** The columns of a wallet export: each movement, flat. */
const ENTRY_COLUMNS: readonly Column<WalletEntryView>[] = [
  { name: 'id', kind: 'text', read: (row) => row.id },
  { name: 'at', kind: 'text', read: (row) => row.at },
  { name: 'effectiveAt', kind: 'text', read: (row) => row.effectiveAt },
  { name: 'kind', kind: 'text', read: (row) => row.kind },
  { name: 'isSystemGenerated', kind: 'text', read: (row) => row.isSystemGenerated },
  { name: 'amountNanoUsd', kind: 'number', read: (row) => row.amountNanoUsd },
  { name: 'amountCredits', kind: 'number', read: (row) => row.amountCredits },
  { name: 'balanceAfterNanoUsd', kind: 'number', read: (row) => row.balanceAfterNanoUsd },
  { name: 'balanceAfterCredits', kind: 'number', read: (row) => row.balanceAfterCredits },
  { name: 'description', kind: 'text', read: (row) => row.description },
  { name: 'expiresAt', kind: 'text', read: (row) => row.expiresAt },
  { name: 'refundsEntryId', kind: 'text', read: (row) => row.refundsEntryId },
  { name: 'usageRecordId', kind: 'text', read: (row) => row.usage?.recordId ?? null },
  { name: 'usageFeature', kind: 'text', read: (row) => row.usage?.feature ?? null },
  { name: 'usageProvider', kind: 'text', read: (row) => row.usage?.provider ?? null },
  { name: 'usageModel', kind: 'text', read: (row) => row.usage?.model ?? null },
  { name: 'usageOperation', kind: 'text', read: (row) => row.usage?.operation ?? null },
  { name: 'usageTotalTokens', kind: 'number', read: (row) => row.usage?.totalTokens ?? null }
]

/** The columns of a usage export after its dimensions: the totals of each group. */
const TOTAL_COLUMNS: readonly Column<UsageGroupView>[] = [
  { name: 'calls', kind: 'number', read: (row) => row.calls },
  { name: 'totalTokens', kind: 'number', read: (row) => row.totalTokens },
  { name: 'rawCostNanoUsd', kind: 'number', read: (row) => row.rawCostNanoUsd },
  { name: 'surchargeNanoUsd', kind: 'number', read: (row) => row.surchargeNanoUsd },
  { name: 'billedCostNanoUsd', kind: 'number', read: (row) => row.billedCostNanoUsd },
  { name: 'cacheSavingsNanoUsd', kind: 'number', read: (row) => row.cacheSavingsNanoUsd }
]

/** The columns of a usage export: one text column for each dimension asked for, then the totals. */
function usageColumns(dimensions: readonly string[]): readonly Column<UsageGroupView>[] {
  const named = dimensions.map((dimension): Column<UsageGroupView> => ({
    name: dimension,
    kind: 'text',
    read: (row): Cell => row.group[dimension]
  }))
  return [...named, ...TOTAL_COLUMNS]
}

/** The rows of an export as it keeps them: each page as the bytes of {@link holdPage}, and how many rows there are. */
interface Held {
  readonly pages: readonly Buffer[]
  readonly count: number
}

/** One page of rows, held as bytes. */
function heldPage<T>(columns: readonly Column<T>[], rows: readonly T[]): Buffer {
  return Buffer.from(holdPage(columns, rows), 'utf8')
}

/**
 * Every row of a read, page after page, up to the ceiling of an export, each page held as bytes as soon as it is read.
 *
 * @param context The context of the read.
 * @param input The parameters of the export; its `limit` and `cursor` are not used.
 * @param columns The columns the rows are written with.
 * @param read The read of one page.
 * @returns The pages and the number of rows, at most `maxExportRows`.
 * @throws {AiTokensException} `AI_TOKENS_LIMIT_EXCEEDED` naming `maxExportRows` as soon as one more row than that exists.
 */
async function collect<T>(
  context: AdminReadContext,
  input: Readonly<Record<string, unknown>>,
  columns: readonly Column<T>[],
  read: (page: Readonly<Record<string, unknown>>) => Promise<AdminPage<T>>
): Promise<Held> {
  const max = context.bounds.maxExportRows
  const limit = Math.min(context.bounds.maxPageSize, max + 1)
  const pages: Buffer[] = []
  let count = 0
  let cursor: string | undefined
  do {
    const page = await read({ ...input, limit, cursor })
    count += page.items.length
    if (count > max) throw exceeded('maxExportRows')
    // Stryker disable next-line ConditionalExpression,EqualityOperator: equivalent: an empty page held is an empty list of rows, read as no row
    if (page.items.length > 0) pages.push(heldPage(columns, page.items))
    cursor = page.nextCursor ?? undefined
  } while (cursor !== undefined)
  return { pages, count }
}

/** Every group of a usage summary, from one read of the store, up to the ceiling of an export, held as pages of at most `maxPageSize` groups. */
async function snapshot(
  context: AdminReadContext,
  input: Readonly<Record<string, unknown>>,
  columns: readonly Column<UsageGroupView>[]
): Promise<Held> {
  const rows = await summarizeUsageSnapshot(context, input)
  if (rows.length > context.bounds.maxExportRows) throw exceeded('maxExportRows')
  const size = context.bounds.maxPageSize
  const pages: Buffer[] = []
  // Stryker disable next-line EqualityOperator: equivalent: the page one step past the last row holds no row, and a page of no row reads as none
  for (let start = 0; start < rows.length; start += size) {
    pages.push(heldPage(columns, rows.slice(start, start + size)))
  }
  return { pages, count: rows.length }
}

/** An end of a window as the audit event writes it: the instant in ISO form, or absent when the read left that end open. */
function instantOf(end: Date | undefined): string | undefined {
  return end?.toISOString()
}

/**
 * What an export takes from the parameters, read once and by name before its first await: `read` is what the reads are given, a plain
 * object of copies, and `slice` is what the audit event says. Both come from the same values, so the event names what the rows are, whatever
 * the host does to its own object while the export runs and whether a member is a field, an accessor or inherited.
 */
interface Plan {
  readonly read: Readonly<Record<string, unknown>>
  readonly slice: Slice
}

/** The plan of a wallet export, checked in the order the read checks: the owner, the kinds, then the window. */
function walletPlan(
  input: Readonly<Record<string, unknown>>,
  context: AdminReadContext,
  tenantId: string
): Plan {
  const who = owner(input.owner)
  const chosen = kinds(input.kinds)
  const { from, to } = range(input.from, input.to, context.bounds)
  return {
    read: {
      tenantId,
      owner: who,
      kinds: chosen,
      from,
      to,
      order: input.order,
      signal: input.signal
    },
    slice: {
      owner: who,
      ...(from === undefined ? {} : { from: instantOf(from) }),
      ...(to === undefined ? {} : { to: instantOf(to) }),
      ...(chosen === undefined ? {} : { kinds: chosen })
    }
  }
}

/**
 * The plan of a usage export. The export has already checked the dimensions and the tenant; this checks the scope, the window and the
 * filters, in that order.
 */
function usagePlan(
  input: Readonly<Record<string, unknown>>,
  context: AdminReadContext,
  tenantId: string,
  dimensions: readonly string[]
): Plan {
  const scope = usageScope(input.scope)
  const period = window(input.from, input.to, context.bounds)
  const filters = usageFilters(input.filters)
  return {
    read: {
      tenantId,
      scope,
      from: period.from,
      to: period.to,
      groupBy: dimensions,
      filters,
      orderBy: input.orderBy,
      signal: input.signal
    },
    slice: {
      from: period.from.toISOString(),
      to: period.to.toISOString(),
      groupBy: dimensions,
      ...(scope === undefined ? {} : { scope }),
      filters
    }
  }
}

/** What the audit event says besides the export, the tenant, the format and the row count: which slice of the data it was. */
type Slice = Readonly<Record<string, unknown>>

/**
 * The options of a call as the audit hook is given them. When they are an object, a copy of its `actor` and of its other own names, each
 * read once and by name, so an edit the host makes to its own object while the export runs cannot change who the event names, and a name
 * the hook does not take reaches it to be refused. A name that cannot be read becomes an `actor` the hook refuses. What is not an
 * object, `null` included, is handed over as it is, for the hook to refuse. The hook still decides whether the options are valid.
 */
function optionsOf(options: unknown): unknown {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) return options
  try {
    const others = Object.keys(options)
      .filter((key) => key !== 'actor')
      .map((key) => [key, (options as Record<string, unknown>)[key]])
    return { ...Object.fromEntries(others), actor: (options as { readonly actor?: unknown }).actor }
  } catch {
    return { actor: null }
  }
}

/** What one export is, for its audit event and its stream. */
interface Release<T> {
  readonly name: string
  readonly tenantId: string
  readonly format: ExportFormat
  readonly slice: Slice
  readonly columns: readonly Column<T>[]
  readonly held: Held
}

/** The pages as text, one at a time, so no more than one page is text at once. */
function* textOf(pages: readonly Buffer[]): Generator<string, void, undefined> {
  for (const page of pages) yield page.toString('utf8')
}

/**
 * Records the export and opens its stream. A bad `options.actor`, or a name the options do not take, refuses it before any byte; a failed delivery of the event does not.
 *
 * @param audit The audit hook.
 * @param options The `AdminCallOptions` the caller passed.
 * @param release The export.
 * @returns The stream.
 */
async function openStream<T>(
  audit: AiTokensAdminAudit,
  options: unknown,
  { name, tenantId, format, slice, columns, held }: Release<T>
): Promise<Readable> {
  await audit(
    'ai_tokens.admin.export',
    { export: name, tenantId, format, rows: held.count, ...slice },
    options
  )
  return Readable.from(serializeHeld(columns, textOf(held.pages), format))
}

/**
 * Runs an export holding one of its instance's slots: the slot is taken before `build` reads the store, and is given back when `build`
 * fails or throws, and when the stream it returns closes.
 *
 * @param context The context of the read.
 * @param build Reads the rows and opens the stream.
 * @returns The stream.
 * @throws {AiTokensException} `AI_TOKENS_EXPORT_BUSY` before `build` runs when every slot is taken.
 */
async function withSlot(
  context: AdminReadContext,
  build: () => Promise<Readable>
): Promise<Readable> {
  const release = slotsOf(context.bounds).take()
  try {
    const stream = await build()
    holdSlot(stream, release, context.bounds.timeoutMs)
    return stream
  } catch (error) {
    release()
    throw error
  }
}

/**
 * The movements of one wallet owner, as CSV or JSON.
 *
 * @param context The context of the read.
 * @param audit The audit hook.
 * @param given As {@link listWalletEntries}, without `limit` and `cursor`.
 * @param format `'csv'` or `'json'`.
 * @param options `AdminCallOptions`: the `actor` of the audit event.
 * @returns The stream, one row to a chunk.
 * @throws {AiTokensException} As {@link listWalletEntries}, `AI_TOKENS_INVALID_QUERY` naming `format`, `AI_TOKENS_LIMIT_EXCEEDED` naming
 * `maxExportRows` for more rows than that, `AI_TOKENS_EXPORT_BUSY` when every slot is taken, and `AI_TOKENS_INVALID_CONFIG` for a bad `actor` or a name the options do not take.
 */
export async function exportWalletEntries(
  context: AdminReadContext,
  audit: AiTokensAdminAudit,
  given: unknown,
  format: unknown,
  options: unknown
): Promise<Readable> {
  const input = readParams(given, ADMIN_MEMBERS.walletEntries)
  const chosen = oneOf('format', format, EXPORT_FORMATS)
  const tenantId = text('tenantId', input.tenantId)
  const audited = optionsOf(options)
  requireWallets(context)
  const { read, slice } = walletPlan(input, context, tenantId)
  return withSlot(context, async () =>
    openStream(audit, audited, {
      name: 'walletEntries',
      tenantId,
      format: chosen,
      slice,
      columns: ENTRY_COLUMNS,
      held: await collect(context, read, ENTRY_COLUMNS, (page) => listWalletEntries(context, page))
    })
  )
}

/**
 * One usage summary, as CSV or JSON: one row for each group.
 *
 * @param context The context of the read.
 * @param audit The audit hook.
 * @param given As {@link summarizeUsageSnapshot}, without `limit` and `cursor`.
 * @param format `'csv'` or `'json'`.
 * @param options `AdminCallOptions`: the `actor` of the audit event.
 * @returns The stream, one row to a chunk.
 * @throws {AiTokensException} As {@link summarizeUsageSnapshot}, `AI_TOKENS_INVALID_QUERY` naming `format`, `AI_TOKENS_LIMIT_EXCEEDED` naming
 * `maxExportRows` for more groups than that, `AI_TOKENS_EXPORT_BUSY` when every slot is taken, and `AI_TOKENS_INVALID_CONFIG` for a bad `actor` or a name the options do not take.
 */
export async function exportUsageSummary(
  context: AdminReadContext,
  audit: AiTokensAdminAudit,
  given: unknown,
  format: unknown,
  options: unknown
): Promise<Readable> {
  const input = readParams(given, ADMIN_MEMBERS.usageSummary)
  const chosen = oneOf('format', format, EXPORT_FORMATS)
  const dimensions = groupBy(input.groupBy)
  const tenantId = text('tenantId', input.tenantId)
  const audited = optionsOf(options)
  const { read, slice } = usagePlan(input, context, tenantId, dimensions)
  const columns = usageColumns(dimensions)
  return withSlot(context, async () =>
    openStream(audit, audited, {
      name: 'usageSummary',
      tenantId,
      format: chosen,
      slice,
      columns,
      held: await snapshot(context, read, columns)
    })
  )
}
