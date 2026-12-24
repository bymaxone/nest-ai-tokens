/**
 * @fileoverview The held form of an export: a page kept as the values of its cells and written later is byte for byte the text the
 * rows would have written, in both formats, for no row, one page, a page boundary, and the cells JSON cannot carry as they are.
 * @layer test
 */

import { serialize } from '../../../test/fakes/export-oracle'
import { holdPage, serializeHeld } from './export-format'
import type { Cell, Column, ExportFormat } from './export-format'

/** A row of three cells of every kind a view holds. */
interface Row {
  readonly text: Cell
  readonly amount: Cell
  readonly count: Cell
}

const COLUMNS: readonly Column<Row>[] = [
  { name: 'text', kind: 'text', read: (row) => row.text },
  { name: 'amount', kind: 'number', read: (row) => row.amount },
  { name: 'count', kind: 'number', read: (row) => row.count }
]

/** `size` rows of plain values. */
function rows(size: number): Row[] {
  return Array.from({ length: size }, (_, index) => ({
    text: `row ${String(index)}, "quoted"`,
    amount: index % 2 === 0 ? '-500' : '9007199254740993',
    count: index
  }))
}

/** The rows split into pages of `size` rows and held. */
function held(all: readonly Row[], size: number): string[] {
  const pages: string[] = []
  for (let at = 0; at < all.length; at += size)
    pages.push(holdPage(COLUMNS, all.slice(at, at + size)))
  return pages
}

/** What the direct writer writes, and what the held form writes, as chunk lists. */
function both(all: readonly Row[], size: number, format: ExportFormat): [string[], string[]] {
  return [
    [...serialize(COLUMNS, all, format)],
    [...serializeHeld(COLUMNS, held(all, size), format)]
  ]
}

describe('serializeHeld', () => {
  /** No row, one row, one full page, a page and one row, and several pages: the same chunks, one row each. */
  it.each([0, 1, 3, 4, 7, 9])('writes %i rows as serialize does, in both formats', (size) => {
    for (const format of ['csv', 'json'] as const) {
      const [expected, actual] = both(rows(size), 3, format)
      expect(actual).toEqual(expected)
    }
  })

  /** A cell JSON cannot carry as a number comes back as the number: `NaN` and the infinities print as the direct writer prints them. */
  it('writes a non-finite number as serialize does', () => {
    const odd: Row[] = [
      { text: 'a', amount: Number.NaN, count: Number.POSITIVE_INFINITY },
      { text: 'b', amount: Number.NEGATIVE_INFINITY, count: -0 }
    ]
    for (const format of ['csv', 'json'] as const) {
      const [expected, actual] = both(odd, 1, format)
      expect(actual).toEqual(expected)
    }
    expect([...serializeHeld(COLUMNS, held(odd, 2), 'csv')][1]).toBe('a,NaN,Infinity\r\n')
  })

  /** A lone surrogate, a line separator and a NUL survive the page text, byte for byte. */
  it('writes a lone surrogate and other awkward text as serialize does', () => {
    const odd: Row[] = [
      { text: '\ud800', amount: '1', count: 1 },
      { text: 'a b\u0000c', amount: '2', count: 2 },
      { text: '=1+1', amount: '-3', count: 3 },
      { text: null, amount: undefined, count: true }
    ]
    for (const format of ['csv', 'json'] as const) {
      const [expected, actual] = both(odd, 2, format)
      expect(
        Buffer.from(actual.join(''), 'utf8').equals(Buffer.from(expected.join(''), 'utf8'))
      ).toBe(true)
      expect(actual).toEqual(expected)
    }
  })

  /** What an export keeps is text of values, not rows: no column name and no object. */
  it('holds the values of a page and no row object', () => {
    expect(holdPage(COLUMNS, [{ text: 'a', amount: '1', count: 2 }])).toBe('[["a","1",2]]')
    expect(holdPage(COLUMNS, [])).toBe('[]')
  })

  /** The pages are read one at a time: a page that is never reached is never parsed. */
  it('parses a page only when its rows are reached', () => {
    const chunks = serializeHeld(COLUMNS, ['[["a","1",1]]', 'not json'], 'csv')
    expect(chunks.next().value).toBe('text,amount,count\r\n')
    expect(chunks.next().value).toBe('a,1,1\r\n')
    expect(() => chunks.next()).toThrow(SyntaxError)
  })
})
