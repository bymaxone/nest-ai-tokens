/**
 * @fileoverview The opaque cursor: what it round-trips, the stable fingerprint of a query, and every way a cursor that is not exactly
 * what the module handed out is refused.
 * @layer test
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { decodeCursor, encodeCursor, fingerprint, MAX_CURSOR_LENGTH } from './admin-cursor'

/** Whether a call is refused as an invalid cursor. */
function refused(run: () => unknown): void {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(AiTokensException)
    const body = (error as AiTokensException).getResponse() as {
      error: { code: string; details: { argument: string } }
    }
    expect(body.error.code).toBe('AI_TOKENS_INVALID_QUERY')
    expect(body.error.details.argument).toBe('cursor')
    expect((error as AiTokensException).getStatus()).toBe(400)
    return
  }
  throw new Error('expected a refusal')
}

/** A cursor made by hand from a body, with no check on it. */
function forged(body: unknown): string {
  return Buffer.from(JSON.stringify(body), 'utf8').toString('base64url')
}

/** The fingerprint of `{ tenantId: 't1', kinds: ['grant'] }`, written out so no package code runs while the file loads. */
const QUERY = '{"kinds":["grant"],"tenantId":"t1"}'

describe('fingerprint', () => {
  /** The same query written in another member order is the same text. */
  it('does not depend on the order of the members, at any depth', () => {
    expect(fingerprint({ a: 1, b: { y: 2, x: 3 } })).toBe(fingerprint({ b: { x: 3, y: 2 }, a: 1 }))
  })

  /** Different queries differ, and an array keeps its order. */
  it('tells different queries apart', () => {
    expect(fingerprint({ a: 1 })).not.toBe(fingerprint({ a: 2 }))
    expect(fingerprint({ a: [1, 2] })).not.toBe(fingerprint({ a: [2, 1] }))
  })

  /** A bigint is its decimal text, an instant is its ISO text and an undefined member is left out. */
  it('writes a bigint and an instant as text and drops undefined', () => {
    expect(fingerprint({ n: 12n, at: new Date('2026-01-01T00:00:00.000Z'), gone: undefined })).toBe(
      '{"at":"2026-01-01T00:00:00.000Z","n":"12"}'
    )
  })

  /** The query the other rows use is the text this module writes for it. */
  it('writes the query the rows below use as its own text', () => {
    expect(fingerprint({ tenantId: 't1', kinds: ['grant'] })).toBe(QUERY)
  })

  /** A null member is kept as null, not read as an object whose members can be listed. */
  it('keeps a null member', () => {
    expect(fingerprint({ b: null, a: { c: null } })).toBe('{"a":{"c":null},"b":null}')
  })
})

describe('encodeCursor and decodeCursor', () => {
  /** A position survives the round trip for the same query, and the cursor is URL-safe text. */
  it('round-trips a position and is URL-safe', () => {
    const cursor = encodeCursor(QUERY, ['2026-01-01T00:00:00.000Z', 'entry-9'])
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(decodeCursor(cursor, QUERY)).toEqual(['2026-01-01T00:00:00.000Z', 'entry-9'])
  })

  /** A cursor of another query is refused, so a position never moves to a query it does not belong to. */
  it('refuses a cursor sent with another query', () => {
    const cursor = encodeCursor(QUERY, ['k'])
    refused(() => decodeCursor(cursor, fingerprint({ tenantId: 't2', kinds: ['grant'] })))
  })

  /** Anything that is not text is refused before it is parsed. */
  it.each([[undefined], [null], [7], [{}], [['x']]])('refuses %p', (value) => {
    refused(() => decodeCursor(value, QUERY))
  })

  /** A value that is not text, or is above the ceiling, is refused without being parsed. */
  it.each([[7], ['A'.repeat(MAX_CURSOR_LENGTH + 1)]])('does not parse %p', (value) => {
    const parse = jest.spyOn(JSON, 'parse')
    try {
      refused(() => decodeCursor(value, QUERY))
      expect(parse).not.toHaveBeenCalled()
    } finally {
      parse.mockRestore()
    }
  })

  /** The empty string and an input above the length ceiling are refused. */
  it('refuses an empty cursor and one above the length ceiling', () => {
    refused(() => decodeCursor('', QUERY))
    refused(() => decodeCursor('A'.repeat(MAX_CURSOR_LENGTH + 1), QUERY))
  })

  /** The ceiling is inclusive: a cursor of exactly that many characters is handed out and read back, one more is refused. */
  it('accepts a cursor of exactly the ceiling length and refuses one character more', () => {
    const overhead = JSON.stringify({ v: 1, q: '', k: ['k'] }).length
    const exact = encodeCursor('q'.repeat(1536 - overhead), ['k'])
    expect(exact).toHaveLength(MAX_CURSOR_LENGTH)
    expect(decodeCursor(exact, 'q'.repeat(1536 - overhead))).toEqual(['k'])
    refused(() => encodeCursor('q'.repeat(1537 - overhead), ['k']))
    const over = forged({ v: 1, q: 'q'.repeat(1537 - overhead), k: ['k'] })
    expect(over.length).toBeGreaterThan(MAX_CURSOR_LENGTH)
    refused(() => decodeCursor(over, 'q'.repeat(1537 - overhead)))
  })

  /** A cursor of the ceiling's exact length is parsed, and the one a position cannot build above it is refused at encode. */
  it('refuses to hand out a cursor above the length ceiling', () => {
    refused(() => encodeCursor('q'.repeat(MAX_CURSOR_LENGTH), ['k']))
  })

  /** Text that is not the canonical encoding of what was parsed is refused, however lenient the decoder is. */
  it('refuses a non-canonical encoding', () => {
    const cursor = encodeCursor(QUERY, ['k'])
    refused(() => decodeCursor(`${cursor}=`, QUERY))
    refused(() => decodeCursor(`${cursor}!`, QUERY))
    refused(() => decodeCursor(cursor.replace(/^./, '*'), QUERY))
  })

  /** Text that decodes but is not JSON is refused. */
  it('refuses text that is not JSON', () => {
    refused(() => decodeCursor(Buffer.from('not json', 'utf8').toString('base64url'), QUERY))
  })

  /** A body that is not exactly the three members of this version is refused. */
  it.each([
    ['null', null],
    ['an array', [1, QUERY, ['k']]],
    ['a number', 5],
    ['another version', { v: 2, q: QUERY, k: ['k'] }],
    ['no version', { q: QUERY, k: ['k'] }],
    ['an extra member', { v: 1, q: QUERY, k: ['k'], x: 1 }],
    ['a missing position', { v: 1, q: QUERY, z: 1 }]
  ])('refuses a body that is %s', (_name, body) => {
    refused(() => decodeCursor(forged(body), QUERY))
  })

  /** Valid members written another way (reordered, spaced, or repeated) are not what `encodeCursor` makes, so they are refused. */
  it.each([
    ['reordered members', `{"k":["k"],"q":${JSON.stringify(QUERY)},"v":1}`],
    ['spaces between members', `{"v":1, "q":${JSON.stringify(QUERY)}, "k":["k"]}`],
    ['a repeated member', `{"v":1,"q":"x","q":${JSON.stringify(QUERY)},"k":["k"]}`]
  ])('refuses a cursor whose JSON has %s', (_name, json) => {
    refused(() => decodeCursor(Buffer.from(json, 'utf8').toString('base64url'), QUERY))
  })

  /** The position must be one to eight short, NUL-free texts. */
  it.each([
    ['not an array', 'k'],
    ['empty', []],
    ['nine values', Array.from({ length: 9 }, () => 'k')],
    ['a number', [1]],
    ['an empty value', ['']],
    ['an over-long value', ['k'.repeat(257)]],
    ['a value with a NUL', ['a\u0000b']],
    ['a nested array', [['k']]],
    ['a good value then an empty one', ['k', '']],
    ['a good value then a number', ['k', 1]]
  ])('refuses a position that is %s', (_name, position) => {
    refused(() => decodeCursor(forged({ v: 1, q: QUERY, k: position }), QUERY))
  })

  /** The same bounds hold when a cursor is made, and the largest allowed position is accepted. */
  it('applies the position bounds when a cursor is made', () => {
    refused(() => encodeCursor(QUERY, []))
    refused(() =>
      encodeCursor(
        QUERY,
        Array.from({ length: 9 }, () => 'k')
      )
    )
    refused(() => encodeCursor(QUERY, ['k'.repeat(257)]))
    refused(() => encodeCursor(QUERY, ['k', '']))
    const largest = Array.from({ length: 8 }, () => 'k'.repeat(10))
    expect(decodeCursor(encodeCursor(QUERY, largest), QUERY)).toEqual(largest)
    expect(decodeCursor(encodeCursor(QUERY, ['k'.repeat(256)]), QUERY)).toHaveLength(1)
  })
})
