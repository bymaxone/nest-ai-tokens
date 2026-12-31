/**
 * @fileoverview The totals a usage export may write after its dimensions. One table names each of them, its kind and where it reads from a
 * group, so the names a caller may ask for, the cells of the CSV and the keys of the JSON come from the same place and cannot drift.
 * @layer admin
 */

import type { Cell, Column, ColumnKind } from '../shared/utils/export-format'
import { oneOf } from './admin-usage-query'
import { invalid } from './admin-validation'
import type { UsageGroupView } from './admin-views.types'

/** Every total a usage export may write, in the order a caller sees them listed. */
export const USAGE_EXPORT_COLUMNS = [
  'calls',
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'rawCostNanoUsd',
  'surchargeNanoUsd',
  'billedCostNanoUsd',
  'billedCostCredits',
  'cacheSavingsNanoUsd'
] as const

/** One total a usage export may write. */
export type UsageExportColumn = (typeof USAGE_EXPORT_COLUMNS)[number]

/** What the table knows of a total: how its cell is written and where the cell comes from. */
interface TotalColumn {
  readonly kind: ColumnKind
  readonly read: (row: UsageGroupView) => Cell
}

/** The table: the compiler refuses a name of {@link USAGE_EXPORT_COLUMNS} it does not have and a name it has beyond them. */
const TOTAL_COLUMNS: Readonly<Record<UsageExportColumn, TotalColumn>> = {
  calls: { kind: 'number', read: (row) => row.calls },
  inputTokens: { kind: 'number', read: (row) => row.inputTokens },
  outputTokens: { kind: 'number', read: (row) => row.outputTokens },
  totalTokens: { kind: 'number', read: (row) => row.totalTokens },
  rawCostNanoUsd: { kind: 'number', read: (row) => row.rawCostNanoUsd },
  surchargeNanoUsd: { kind: 'number', read: (row) => row.surchargeNanoUsd },
  billedCostNanoUsd: { kind: 'number', read: (row) => row.billedCostNanoUsd },
  billedCostCredits: { kind: 'number', read: (row) => row.billedCostCredits },
  cacheSavingsNanoUsd: { kind: 'number', read: (row) => row.cacheSavingsNanoUsd }
}

/** The totals a usage export writes when the caller names none: the six the export has always written, in their order. */
export const DEFAULT_USAGE_EXPORT_COLUMNS: readonly UsageExportColumn[] = [
  'calls',
  'totalTokens',
  'rawCostNanoUsd',
  'surchargeNanoUsd',
  'billedCostNanoUsd',
  'cacheSavingsNanoUsd'
]

/**
 * The total a name stands for, as a column of a usage export.
 *
 * @param name A name of {@link USAGE_EXPORT_COLUMNS}.
 * @returns Its column.
 */
export function totalColumn(name: UsageExportColumn): Column<UsageGroupView> {
  return { name, ...TOTAL_COLUMNS[name] }
}

/**
 * The totals a caller asked a usage export to write.
 *
 * @param value What the caller gave, or `undefined` for the default list.
 * @returns The names, in the order given; `undefined` when the caller gave none.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `columns` for a value that is not a list, an empty list, a name outside
 * {@link USAGE_EXPORT_COLUMNS}, a name given twice, and a list with more names than there are totals.
 */
export function usageExportColumns(value: unknown): UsageExportColumn[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw invalid('columns')
  const list = value as unknown[]
  const length = list.length
  if (length < 1 || length > USAGE_EXPORT_COLUMNS.length) throw invalid('columns')
  // By position, bounded by the length read above: an iterator the list carries is never run.
  const names = Array.from({ length }, (_, at) => oneOf('columns', list[at], USAGE_EXPORT_COLUMNS))
  if (new Set(names).size !== names.length) throw invalid('columns')
  return names
}
