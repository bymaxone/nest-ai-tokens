/**
 * @fileoverview The writer an export had before it kept cell values: one pass over row objects, written independently of the held form so
 * a spec can compare the two byte for byte. It is a reference for specs and ships nowhere.
 * @layer test
 */

import { csvCell } from '../../src/shared/utils/export-format'
import type { Column, ExportFormat } from '../../src/shared/utils/export-format'

/**
 * The text of an export of `rows`, in chunks of one row each: CSV starts with its header, also with no row; JSON is one array.
 *
 * @param columns The columns, in order.
 * @param rows The rows.
 * @param format The format.
 * @returns The chunks.
 */
export function* serialize<T>(
  columns: readonly Column<T>[],
  rows: readonly T[],
  format: ExportFormat
): Generator<string, void, undefined> {
  if (format === 'csv') {
    yield `${columns.map((column) => csvCell('text', column.name)).join(',')}\r\n`
    for (const row of rows)
      yield `${columns.map((column) => csvCell(column.kind, column.read(row))).join(',')}\r\n`
    return
  }
  yield '['
  for (const [index, row] of rows.entries()) {
    const object = JSON.stringify(
      Object.fromEntries(columns.map((column) => [column.name, column.read(row) ?? null]))
    )
    yield `${index === 0 ? '' : ','}${object}`
  }
  yield ']'
}
