/**
 * @fileoverview The text of an export: CSV or JSON, one row at a time. Each column declares its kind, because the guard against a cell a
 * spreadsheet would read as a formula belongs to text cells only: a decimal amount such as `-500` is a number and stays as it is.
 * Internal, not exported from the public barrel: the admin exports and the usage report both write their CSV through it.
 * @layer shared
 */

/** The formats of an export. */
export const EXPORT_FORMATS = ['csv', 'json'] as const

/** One format of an export. */
export type ExportFormat = (typeof EXPORT_FORMATS)[number]

/** What a column holds: text a host or a person wrote, or a number, which includes a decimal amount that may be negative. */
export type ColumnKind = 'text' | 'number'

/** The value of one cell; `null`, and a value a row does not have, is an empty cell in CSV and `null` in JSON. */
export type Cell = string | number | boolean | null | undefined

/** One column of an export: its name, its kind and where it reads from a row. */
export interface Column<T> {
  readonly name: string
  readonly kind: ColumnKind
  readonly read: (row: T) => Cell
}

/** The characters a spreadsheet reads as the start of a formula when they begin a cell. */
const FORMULA_START = /^[=+\-@\t\r\n]/

/** A negative decimal number: the only form of an amount or a count that starts as a formula. */
const NEGATIVE_DECIMAL = /^-\d+(\.\d+)?$/

/** A cell that needs quotes in CSV. */
const NEEDS_QUOTES = /["\r\n,]/

/**
 * One CSV cell. A text cell that starts as a formula starts with an apostrophe, which a spreadsheet shows and does not evaluate; a
 * number is written as it is. A string in a number column that is not a decimal is held to the rule of a text cell.
 *
 * @param kind The kind of the column.
 * @param value The cell.
 * @returns The cell as one CSV field.
 */
export function csvCell(kind: ColumnKind, value: Cell): string {
  if (value === null || value === undefined) return ''
  const raw = String(value)
  const isNumber = kind === 'number' && (typeof value !== 'string' || NEGATIVE_DECIMAL.test(value))
  const safe = FORMULA_START.test(raw) && !isNumber ? `'${raw}` : raw
  return NEEDS_QUOTES.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
}

/** The header line of a CSV export. */
function csvHeader<T>(columns: readonly Column<T>[]): string {
  return `${columns.map((column) => csvCell('text', column.name)).join(',')}\r\n`
}

/** One row line of a CSV export. */
function csvLine<T>(columns: readonly Column<T>[], row: T): string {
  return `${columns.map((column) => csvCell(column.kind, column.read(row))).join(',')}\r\n`
}

/** One row as a JSON object, its members in the order of the columns. */
function jsonObject<T>(columns: readonly Column<T>[], row: T): string {
  return JSON.stringify(
    Object.fromEntries(columns.map((column) => [column.name, column.read(row) ?? null]))
  )
}

/**
 * The text of an export, in chunks of one row each. CSV starts with its header, also when there is no row; JSON is one array, `[]` when
 * there is no row.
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
    yield csvHeader(columns)
    for (const row of rows) yield csvLine(columns, row)
    return
  }
  yield '['
  for (const [index, row] of rows.entries())
    yield `${index === 0 ? '' : ','}${jsonObject(columns, row)}`
  yield ']'
}

/** A number the page text cannot carry: `NaN` and the two infinities, held as `{ n }` and read back as the same number. */
interface HeldNumber {
  readonly n: string
}

/** A cell as the held page text carries it. */
type HeldCell = Cell | HeldNumber

/** One cell of a row, as held. A number that JSON writes as `null` is held as a `{ n }` object, so the output of a held page is the output of the row. */
function hold(value: Cell): HeldCell {
  if (typeof value === 'number' && !Number.isFinite(value)) return { n: String(value) }
  return value ?? null
}

/** A held cell back as the cell it was. */
function release(value: HeldCell): Cell {
  return typeof value === 'object' && value !== null ? Number(value.n) : value
}

/**
 * A page of rows as text, each row only the values of its cells in the order of the columns, no column name and no row object. This is
 * what an export keeps between reading a page and writing it, so a million rows hold their values once and not one object each.
 *
 * @param columns The columns, in order.
 * @param rows The rows of one page.
 * @returns The page as JSON text, to give {@link serializeHeld}.
 */
export function holdPage<T>(columns: readonly Column<T>[], rows: readonly T[]): string {
  return JSON.stringify(rows.map((row) => columns.map((column) => hold(column.read(row)))))
}

/** The rows of one held page, each as the cells of the row. */
function cellsOf(page: string): Cell[][] {
  return (JSON.parse(page) as HeldCell[][]).map((cells) => cells.map(release))
}

/**
 * The text of an export from held pages: the same chunks, one row each, as {@link serialize} gives for the rows the pages were held from.
 * One page is parsed at a time, and a page is no longer referenced once its rows are written.
 *
 * @param columns The columns the pages were held with.
 * @param pages The held pages, in order, as {@link holdPage} wrote them.
 * @param format The format.
 * @returns The chunks.
 */
export function* serializeHeld<T>(
  columns: readonly Column<T>[],
  pages: Iterable<string>,
  format: ExportFormat
): Generator<string, void, undefined> {
  if (format === 'csv') yield csvHeader(columns)
  else yield '['
  let count = 0
  for (const page of pages) {
    for (const cells of cellsOf(page)) {
      if (format === 'csv') {
        yield `${columns.map((column, index) => csvCell(column.kind, cells[index])).join(',')}\r\n`
      } else {
        const object = JSON.stringify(
          Object.fromEntries(columns.map((column, index) => [column.name, cells[index] ?? null]))
        )
        yield `${count === 0 ? '' : ','}${object}`
      }
      count += 1
    }
  }
  if (format === 'json') yield ']'
}
