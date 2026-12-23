/**
 * @fileoverview `UsageReportService` — real aggregation over the typed ledger
 * (spec §13). `summarize()` groups `SUM`s across the twelve report dimensions
 * (delegating to the store's optional SQL `summarize`, else a documented
 * in-memory fallback capped at `reporting.maxExportRows`) and computes the
 * cache-savings figure per group from each record's effective price. `export()`
 * streams the full §13.2 field set as CSV or line-delimited JSON with every bigint
 * rendered as a decimal string (§15.5) and, for a non-USD presentation currency,
 * additional `fx`-converted columns (§7.4, presentation-only). Every export emits
 * an `ai_tokens.audit` event — it is an ADMIN-PLANE surface the host MUST restrict
 * to privileged roles (§14.4). No prompt/completion text is ever read or emitted.
 * @layer server
 */

import { Injectable } from '@nestjs/common'
import { Readable } from 'node:stream'
import type {
  LedgerFilter,
  ReportFilter,
  TokenCategory,
  UsageRecord,
  UsageSummary
} from '../../shared'
import { TOKEN_CATEGORIES } from '../../shared'
import { AiTokensException } from '../errors'
import type { AdminCallOptions, ILedgerStore, IPricingStore, ReportGroupBy } from '../interfaces'
import { auditOf, readActorOption } from '../utils/actor'
import { methodOf } from '../utils/field-names'
import { settled } from '../utils/host-settled'
import { ownCopy } from '../utils/own-copy'
import { guardedStore } from '../utils/guarded-store'
import { assertObject, assertReadFilter } from '../utils/argument-guards'
import { withStrictDates } from '../utils/date-guards'
import { REPORT_FILTER_SHAPE, SUMMARIZE_SHAPE } from '../utils/input-fields'
import { csvCell } from '../../shared/utils/export-format'
import type { ColumnKind } from '../../shared/utils/export-format'
import { jsonText } from '../utils/json-text'

/** The resolved-options subset the report service consumes. */
export interface UsageReportOptions {
  currency: string
  fx?: ((date: Date, currency: string) => Promise<bigint> | bigint) | undefined
  reporting: { maxExportRows: number }
}

/** The `summarize()` input: a report filter plus the group-by dimensions. */
export type SummarizeInput = ReportFilter & { groupBy: ReportGroupBy[] }

/** The export serialization format. */
export type ReportExportFormat = 'csv' | 'json'

/** The audit hook the module wires to the event dispatcher (default no-op). */
export type ReportAuditHook = (
  action: string,
  details: Record<string, unknown>,
  actor?: string
) => void

/** The default statuses summed into a report (settled records). */
const BALANCE_STATUSES = ['posted', 'reversed'] as const
/** Nano-USD-per-million divisor for a per-token rate. */
const PER_MILLION = 1_000_000n
/** Nano-USD per USD (fx returns nano-units of the presentation currency PER USD). */
const NANO_PER_USD = 1_000_000_000n

/** Every group-by dimension mapped to `true`, so that the compiler refuses a list that misses a dimension or names one that does not exist. */
const REPORT_GROUPS: Readonly<Record<ReportGroupBy, true>> = {
  day: true,
  week: true,
  month: true,
  feature: true,
  provider: true,
  model: true,
  operation: true,
  serviceTier: true,
  scope: true,
  beneficiary: true,
  tag: true,
  systemCostCategory: true
}

/** Throw unless the group-by of a summary is an array of the documented dimensions; a store reads it as one, and a value that is not iterable fails there with a raw error. */
function assertGroupBy(groupBy: unknown): void {
  const refused = (reason: string): AiTokensException =>
    new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, { reason })
  if (!Array.isArray(groupBy)) throw refused('groupBy must be an array')
  if (
    !groupBy.every(
      (dimension): boolean =>
        typeof dimension === 'string' && Object.hasOwn(REPORT_GROUPS, dimension)
    )
  )
    throw refused('groupBy must name only the documented dimensions')
}

/**
 * Read-side reporting: per-scope cost summaries with currency conversion, CSV
 * and JSON export, paginated history, and per-model analytics. All money is
 * presented in nano-USD internally; `formatNanoUsd` handles display. See file overview.
 */
@Injectable()
export class UsageReportService {
  /**
   * @param store The ledger store port (query + optional SQL summarize).
   * @param pricing The pricing store port (effective rate for cache savings).
   * @param options The resolved currency/fx/reporting settings.
   * @param audit The audit hook; the module wires it to the dispatcher.
   */
  private readonly store: ILedgerStore
  private readonly pricing: IPricingStore

  constructor(
    store: ILedgerStore,
    pricing: IPricingStore,
    private readonly options: UsageReportOptions,
    private readonly audit: ReportAuditHook = (): void => undefined
  ) {
    this.store = guardedStore(store)
    this.pricing = guardedStore(pricing)
  }

  /**
   * Aggregate `SUM … GROUP BY` across the report dimensions. Delegates to the
   * store's SQL `summarize` when present, else aggregates in memory. The in-memory
   * fallback REFUSES to emit partial totals: like `export()` it throws when the
   * filter matches more than `reporting.maxExportRows` rows (paginate instead) — a
   * silent truncation would hand callers incorrect aggregates. An empty `groupBy`
   * yields one grand-total row when something matches and none when nothing does.
   *
   * @param input The report filter plus the group-by dimensions.
   * @returns One {@link UsageSummary} per group.
   * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when the matched rows exceed `reporting.maxExportRows`.
   */
  async summarize(input: SummarizeInput): Promise<UsageSummary[]> {
    assertObject('input', input)
    const { groupBy, ...filter } = withStrictDates(input, SUMMARIZE_SHAPE, ['from', 'to'])
    assertReadFilter(filter)
    assertGroupBy(groupBy)
    const max = this.options.reporting.maxExportRows
    const summarizeMethod = methodOf(this.store, 'summarize')
    const summarizeInStore = summarizeMethod as ILedgerStore['summarize']
    if (summarizeInStore !== undefined)
      return summarizeInStore(toLedgerFilter(filter, max), groupBy)
    const records = await this.store.query(toLedgerFilter(filter, max + 1))
    this.assertWithinMaxRows(records.length, 'summarize')
    const groups = new Map<string, UsageSummary>()
    for (const record of records) {
      const savings = await this.cacheSavings(record)
      for (const group of expandGroups(record, groupBy)) {
        const key = jsonText(group)
        const summary = groups.get(key) ?? emptySummary(group)
        accumulate(summary, record, savings)
        groups.set(key, summary)
      }
    }
    return [...groups.values()]
  }

  /**
   * Stream the §13.2 export field set as CSV or line-delimited JSON, bigints as
   * decimal strings, plus fx-converted columns for a non-USD currency. Emits an
   * `ai_tokens.audit` event. ADMIN PLANE (§14.4): restrict to privileged roles.
   *
   * @param filter The report filter.
   * @param format `'csv'` or `'json'` (ndjson).
   * @param options The actor behind the call, for the audit event.
   * @returns A readable stream of the export.
   * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when the result exceeds `reporting.maxExportRows`.
   */
  async export(
    given: ReportFilter,
    format: ReportExportFormat,
    options?: AdminCallOptions
  ): Promise<Readable> {
    const actor = readActorOption(options)
    assertObject('filter', given)
    const filter = withStrictDates(given, REPORT_FILTER_SHAPE, ['from', 'to'])
    assertReadFilter(filter)
    const max = this.options.reporting.maxExportRows
    const records = await this.store.query(toLedgerFilter(filter, max + 1))
    this.assertWithinMaxRows(records.length, 'export')
    await auditOf(
      { audit: this.audit },
      'ai_tokens.audit',
      { action: 'export', tenantId: filter.tenantId, format, rows: records.length },
      actor
    )
    return Readable.from(this.serialize(records, format))
  }

  /**
   * Refuse a partial result: throw when a `maxExportRows + 1`-bounded query matched
   * more rows than `reporting.maxExportRows`, signaling the caller to paginate. Both
   * `summarize()` and `export()` share this guard so neither ever silently truncates.
   *
   * @param rowCount The number of rows the `(max + 1)`-bounded query returned.
   * @param operation The operation name for the error reason (`summarize`/`export`).
   * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when `rowCount` exceeds the limit.
   */
  private assertWithinMaxRows(rowCount: number, operation: string): void {
    const max = this.options.reporting.maxExportRows
    if (rowCount > max) {
      throw new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, {
        reason: `${operation} exceeds reporting.maxExportRows (${String(max)}); paginate the filter`
      })
    }
  }

  /** Yield the serialized rows (CSV header + rows, or ndjson lines). */
  private async *serialize(
    records: UsageRecord[],
    format: ReportExportFormat
  ): AsyncGenerator<string> {
    const converting = this.options.currency !== 'USD' && this.options.fx !== undefined
    if (format === 'csv') yield `${csvHeader(this.headers(converting))}\n`
    for (const record of records) {
      const row = await this.rowOf(record, converting)
      yield format === 'csv'
        ? `${csvLine(row)}\n`
        : `${jsonText(Object.fromEntries(row.map((cell) => [cell[0], cell[2]])))}\n`
    }
  }

  /** The ordered header names for the export (with fx columns when converting). */
  private headers(converting: boolean): string[] {
    const base = exportColumns().map((column) => column[0])
    return converting
      ? [
          ...base,
          'presentationCurrency',
          'rawCostConverted',
          'surchargeConverted',
          'billedCostConverted'
        ]
      : base
  }

  /** Build one export row as ordered cells (header, kind, text). */
  private async rowOf(record: UsageRecord, converting: boolean): Promise<ExportCell[]> {
    const cells = baseCells(record)
    if (!converting || this.options.fx === undefined) return cells
    const rate = await settled(this.options.fx(record.occurredAt, this.options.currency))
    return [
      ...cells,
      ['presentationCurrency', 'text', this.options.currency],
      ['rawCostConverted', 'number', convert(record.rawCostNanoUsd, rate).toString()],
      ['surchargeConverted', 'number', convert(record.surchargeNanoUsd, rate).toString()],
      ['billedCostConverted', 'number', convert(record.billedCostNanoUsd, rate).toString()]
    ]
  }

  /** The nano-USD cache savings for a record: `cacheReadTokens × (inputRate − cacheReadRate)`. */
  private async cacheSavings(record: UsageRecord): Promise<bigint> {
    if (record.priceVersionId === null) return 0n
    const rate = await this.pricing.resolveRate(
      record.provider,
      record.model,
      record.operation,
      record.serviceTier,
      record.occurredAt
    )
    if (rate === null) return 0n
    return (
      (BigInt(record.cacheReadTokens) *
        (rate.inputNanoUsdPerMillion - rate.cacheReadNanoUsdPerMillion)) /
      PER_MILLION
    )
  }
}

/** Map a {@link ReportFilter} to a {@link LedgerFilter}, defaulting the settled statuses. */
function toLedgerFilter(given: ReportFilter, limit: number): LedgerFilter {
  // The filter is a rest object of the caller's input and leaves optional names out: it is read as a copy that holds only what it has.
  const filter = ownCopy(given)
  return {
    tenantId: filter.tenantId,
    ...(filter.scope !== undefined ? { scope: filter.scope } : {}),
    ...(filter.beneficiary !== undefined ? { beneficiary: filter.beneficiary } : {}),
    ...(filter.feature !== undefined ? { feature: filter.feature } : {}),
    ...(filter.features !== undefined ? { features: filter.features } : {}),
    ...(filter.provider !== undefined ? { provider: filter.provider } : {}),
    ...(filter.model !== undefined ? { model: filter.model } : {}),
    ...(filter.operation !== undefined ? { operation: filter.operation } : {}),
    ...(filter.serviceTier !== undefined ? { serviceTier: filter.serviceTier } : {}),
    ...(filter.tags !== undefined ? { tags: filter.tags } : {}),
    ...(filter.isSystemCost !== undefined ? { isSystemCost: filter.isSystemCost } : {}),
    ...(filter.systemCostCategory !== undefined
      ? { systemCostCategory: filter.systemCostCategory }
      : {}),
    ...(filter.enforcedOnly !== undefined ? { enforcedOnly: filter.enforcedOnly } : {}),
    status: filter.status ?? [...BALANCE_STATUSES],
    from: filter.from,
    to: filter.to,
    limit
  }
}

/** Expand a record into its group rows (tag grouping unnests the record's tags). */
function expandGroups(record: UsageRecord, groupBy: ReportGroupBy[]): Record<string, string>[] {
  const base: Record<string, string> = {}
  for (const dim of groupBy) {
    if (dim !== 'tag') base[dim] = dimensionValue(record, dim)
  }
  if (!groupBy.includes('tag')) return [base]
  return record.tags.map((tag) => ({ ...base, tag }))
}

/** The group value for one non-tag dimension. */
function dimensionValue(record: UsageRecord, dim: Exclude<ReportGroupBy, 'tag'>): string {
  switch (dim) {
    case 'day':
      return record.occurredAt.toISOString().slice(0, 10)
    case 'week':
      return weekStartUtc(record.occurredAt)
    case 'month':
      return record.occurredAt.toISOString().slice(0, 7)
    case 'feature':
      return record.feature
    case 'provider':
      return record.provider
    case 'model':
      return record.model
    case 'operation':
      return record.operation
    case 'serviceTier':
      return record.serviceTier
    case 'scope':
      return `${record.scope.type}:${record.scope.id}`
    case 'beneficiary':
      return record.beneficiary === undefined
        ? ''
        : `${record.beneficiary.type}:${record.beneficiary.id}`
    default:
      return record.systemCostCategory ?? ''
  }
}

/** The Monday-anchored UTC week start (`YYYY-MM-DD`). */
function weekStartUtc(date: Date): string {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  const isoDay = (utc.getUTCDay() + 6) % 7 // Monday = 0
  utc.setUTCDate(utc.getUTCDate() - isoDay)
  return utc.toISOString().slice(0, 10)
}

/** A zeroed {@link UsageSummary} for a group. */
function emptySummary(group: Record<string, string>): UsageSummary {
  const entries = Object.fromEntries(TOKEN_CATEGORIES.map((category) => [category, 0]))
  const tokens = entries as Record<TokenCategory, number>
  return {
    group,
    records: 0,
    totalTokens: 0,
    tokens,
    rawCostNanoUsd: 0n,
    surchargeNanoUsd: 0n,
    billedCostNanoUsd: 0n,
    cacheSavingsNanoUsd: 0n
  }
}

/** Add one record's amounts into a group summary. */
function accumulate(summary: UsageSummary, record: UsageRecord, savings: bigint): void {
  summary.records += 1
  summary.totalTokens += record.totalTokens
  for (const category of TOKEN_CATEGORIES) summary.tokens[category] += record[`${category}Tokens`]
  summary.rawCostNanoUsd += record.rawCostNanoUsd
  summary.surchargeNanoUsd += record.surchargeNanoUsd
  summary.billedCostNanoUsd += record.billedCostNanoUsd
  summary.cacheSavingsNanoUsd += savings
}

/** Convert a nano-USD amount to nano-units of the presentation currency. */
function convert(nanoUsd: bigint, fxRate: bigint): bigint {
  return (nanoUsd * fxRate) / NANO_PER_USD
}

/** The header line of a CSV export: header names are text cells. */
function csvHeader(headers: string[]): string {
  return headers.map((header) => csvCell('text', header)).join(',')
}

/** Render a CSV line: a text cell that a spreadsheet would read as a formula is prefixed, a decimal amount keeps its sign. */
function csvLine(row: ExportCell[]): string {
  return row.map((cell) => csvCell(cell[1], cell[2])).join(',')
}

/** One export column: its header, and the cell a record puts under it. */
type ExportColumn = readonly [
  header: string,
  kind: ColumnKind,
  cell: (record: UsageRecord) => string
]

/** One cell of an export row: the header, the kind of its column and the text. */
type ExportCell = readonly [header: string, kind: ColumnKind, cell: string]

/** The §13.2 export field set, in column order: the header names and the cells of a row are both read from it. A converted export appends its fx columns. */
function exportColumns(): ExportColumn[] {
  return [
    ['tenantId', 'text', (record) => record.tenantId],
    ['scopeType', 'text', (record) => record.scope.type],
    ['scopeId', 'text', (record) => record.scope.id],
    ['beneficiaryType', 'text', (record) => record.beneficiary?.type ?? ''],
    ['beneficiaryId', 'text', (record) => record.beneficiary?.id ?? ''],
    ['requestedBy', 'text', (record) => record.requestedBy ?? ''],
    ['feature', 'text', (record) => record.feature],
    ['tags', 'text', (record) => record.tags.join(';')],
    ['provider', 'text', (record) => record.provider],
    ['model', 'text', (record) => record.model],
    ['requestedModel', 'text', (record) => record.requestedModel ?? ''],
    ['operation', 'text', (record) => record.operation],
    ['serviceTier', 'text', (record) => record.serviceTier],
    ...TOKEN_CATEGORIES.map((category): ExportColumn => [
      `${category}Tokens`,
      'number',
      (record) => String(record[`${category}Tokens`])
    ]),
    ['totalTokens', 'number', (record) => String(record.totalTokens)],
    [
      'extraUnits',
      'text',
      (record) => (record.extraUnits === undefined ? '' : jsonText(record.extraUnits))
    ],
    ['rawCostNanoUsd', 'number', (record) => record.rawCostNanoUsd.toString()],
    ['surchargeNanoUsd', 'number', (record) => record.surchargeNanoUsd.toString()],
    ['billedCostNanoUsd', 'number', (record) => record.billedCostNanoUsd.toString()],
    ['markupMultiplier', 'number', (record) => String(record.markupMultiplier)],
    ['currency', 'text', (record) => record.currency],
    ['priceMissing', 'text', (record) => String(record.priceMissing)],
    ['occurredAt', 'text', (record) => record.occurredAt.toISOString()],
    ['idempotencyKey', 'text', (record) => record.idempotencyKey],
    ['correlationId', 'text', (record) => record.correlationId ?? ''],
    ['requestId', 'text', (record) => record.requestId ?? ''],
    ['isSystemCost', 'text', (record) => String(record.isSystemCost)],
    ['systemCostCategory', 'text', (record) => record.systemCostCategory ?? ''],
    ['enforced', 'text', (record) => String(record.enforced)],
    ['status', 'text', (record) => record.status]
  ]
}

/** The ordered cells of one record. */
function baseCells(record: UsageRecord): ExportCell[] {
  return exportColumns().map((column): ExportCell => [column[0], column[1], column[2](record)])
}
