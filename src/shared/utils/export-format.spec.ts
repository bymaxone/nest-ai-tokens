/**
 * @fileoverview The text of an export: which cells a spreadsheet would read as a formula and are written with an apostrophe, which cells
 * are quoted, that a decimal amount keeps its sign, and the shape of an empty export and of a one-row export in both formats.
 * @layer test
 */

import { serialize } from '../../../test/fakes/export-oracle'
import { csvCell } from './export-format'
import type { Column } from './export-format'

/** One row of the spec's columns. */
interface Row {
  readonly label: string | null
  readonly amount: string
  readonly count: number
}

/** A text column, a decimal column and a count. */
const COLUMNS: readonly Column<Row>[] = [
  { name: 'label', kind: 'text', read: (row) => row.label },
  { name: 'amount', kind: 'number', read: (row) => row.amount },
  { name: 'count', kind: 'number', read: (row) => row.count }
]

/** Every chunk of an export. */
function chunks(rows: readonly Row[], format: 'csv' | 'json'): string[] {
  return [...serialize(COLUMNS, rows, format)]
}

describe('csvCell', () => {
  /** Each start a spreadsheet reads as a formula gets an apostrophe in a text cell. */
  it.each(['=1+1', '+1', '-x', '@SUM(A1)', '\tx', '\rx', '\nx'])(
    'guards the text cell %j',
    (value) => {
      const cell = csvCell('text', value)
      expect(cell.replace(/^"/, '').startsWith("'")).toBe(true)
    }
  )

  /** A negative decimal amount is a number and is written as it is; a text cell that starts with a minus is guarded. */
  it('keeps a negative amount and guards a text cell that starts with a minus', () => {
    expect(csvCell('number', '-500')).toBe('-500')
    expect(csvCell('number', '-0.500000')).toBe('-0.500000')
    expect(csvCell('text', '-500')).toBe("'-500")
    expect(csvCell('text', '-x')).toBe("'-x")
  })

  /** A string in a number column that is not a decimal is held to the rule of text, so a wrong kind cannot let a formula through. */
  it('guards a string in a number column that is not a decimal', () => {
    expect(csvCell('number', '=1+1')).toBe("'=1+1")
    expect(csvCell('number', '-x')).toBe("'-x")
    expect(csvCell('number', '5.')).toBe('5.')
    expect(csvCell('number', '.5')).toBe('.5')
    expect(csvCell('number', '-1+2')).toBe("'-1+2")
    expect(csvCell('number', '=-1')).toBe("'=-1")
  })

  /** Numbers and booleans are written as their text, and `null` is an empty cell. */
  it('writes numbers, booleans and null', () => {
    expect(csvCell('number', 12)).toBe('12')
    expect(csvCell('number', -3)).toBe('-3')
    expect(csvCell('text', true)).toBe('true')
    expect(csvCell('text', null)).toBe('')
    expect(csvCell('text', undefined)).toBe('')
  })

  /** A cell with a comma, a quote or a line break is quoted, and a quote inside doubles. */
  it('quotes what RFC 4180 says to quote', () => {
    expect(csvCell('text', 'a,b')).toBe('"a,b"')
    expect(csvCell('text', 'say "hi"')).toBe('"say ""hi"""')
    expect(csvCell('text', 'a\nb')).toBe('"a\nb"')
    expect(csvCell('text', 'a\rb')).toBe('"a\rb"')
    expect(csvCell('text', 'plain')).toBe('plain')
  })

  /** The apostrophe goes in before the quotes, so a cell that is both is one quoted field starting with it. */
  it('guards and quotes one cell', () => {
    expect(csvCell('text', '=a,"b"')).toBe('"\'=a,""b"""')
    expect(csvCell('text', '\rx')).toBe('"\'\rx"')
    expect(csvCell('text', '\nx')).toBe('"\'\nx"')
    expect(csvCell('number', '\n5')).toBe('"\'\n5"')
  })

  /** A formula in the middle of a cell, or after a space, is not the start of one. */
  it('leaves a cell that does not start as a formula', () => {
    expect(csvCell('text', 'a=1')).toBe('a=1')
    expect(csvCell('text', ' =1')).toBe(' =1')
    expect(csvCell('text', "'=1")).toBe("'=1")
  })
})

describe('serialize', () => {
  /** CSV has its header and no row when there is none. */
  it('writes the header of an empty CSV export', () => {
    expect(chunks([], 'csv')).toEqual(['label,amount,count\r\n'])
  })

  /** A one-row CSV is the header and one line. */
  it('writes one row of CSV, a row to a chunk', () => {
    expect(chunks([{ label: 'a', amount: '-500', count: 2 }], 'csv')).toEqual([
      'label,amount,count\r\n',
      'a,-500,2\r\n'
    ])
  })

  /** An empty JSON export is an empty array. */
  it('writes [] for an empty JSON export', () => {
    expect(chunks([], 'json').join('')).toBe('[]')
    expect(JSON.parse(chunks([], 'json').join(''))).toEqual([])
  })

  /** A one-row JSON export is an array of one object, its members in the order of the columns. */
  it('writes one row of JSON', () => {
    const text = chunks([{ label: 'a', amount: '-500', count: 2 }], 'json').join('')
    expect(text).toBe('[{"label":"a","amount":"-500","count":2}]')
  })

  /** Rows after the first are joined with a comma, a row to a chunk. */
  it('separates the rows of a JSON export', () => {
    const rows = [
      { label: 'a', amount: '1', count: 1 },
      { label: null, amount: '2', count: 2 }
    ]
    expect(chunks(rows, 'json')).toEqual([
      '[',
      '{"label":"a","amount":"1","count":1}',
      ',{"label":null,"amount":"2","count":2}',
      ']'
    ])
  })

  /** A value a row does not have is `null` in JSON, so the key is never missing. */
  it('writes a value a row does not have as null', () => {
    const columns: readonly Column<{ readonly v?: string }>[] = [
      { name: 'v', kind: 'text', read: (row) => row.v }
    ]
    expect([...serialize(columns, [{}], 'json')].join('')).toBe('[{"v":null}]')
  })

  /** JSON is not read by a spreadsheet: a text that starts as a formula is written as it is. */
  it('does not guard a JSON cell', () => {
    const text = chunks([{ label: '=1+1', amount: '1', count: 1 }], 'json').join('')
    expect(JSON.parse(text)).toEqual([{ label: '=1+1', amount: '1', count: 1 }])
  })

  /** An amount above 2^53 stays the exact decimal text, in both formats. */
  it('keeps an amount above 2^53 exact', () => {
    const rows = [{ label: 'a', amount: '9007199254740993', count: 1 }]
    expect(chunks(rows, 'csv')[1]).toBe('a,9007199254740993,1\r\n')
    expect(chunks(rows, 'json').join('')).toContain('"amount":"9007199254740993"')
  })
})
