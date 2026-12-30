/**
 * @fileoverview The argument checks of the admin reads: identifiers, owner, page size and time window, each with the code and the
 * argument name a refusal carries.
 * @layer test
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { runInNewContext } from 'node:vm'
import { markCallerRefusal } from '../shared/utils/caller-refusal'
import { resolveAdminOptions } from './admin-options'
import {
  abortSignal,
  beforeEnd,
  DEFAULT_EXPIRING_WITHIN_MS,
  expiringWithin,
  kinds,
  order,
  owner,
  ownerType,
  pageLimit,
  params,
  range,
  text,
  window,
  MAX_TEXT_LENGTH,
  asQuery
} from './admin-validation'

/** The options the checks read: pages of 20 up to 100, windows up to a second. */
function bounds(): ReturnType<typeof resolveAdminOptions> {
  return resolveAdminOptions({ defaultPageSize: 20, maxPageSize: 100, maxWindowMs: 1000 }, 500)
}

/** The code and the argument of the refusal a call throws. */
function refusal(run: () => unknown): { code: string; argument: unknown; status: number } {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(AiTokensException)
    const exception = error as AiTokensException
    const body = exception.getResponse() as {
      error: { code: string; details: { argument: unknown } }
    }
    return {
      code: body.error.code,
      argument: body.error.details.argument,
      status: exception.getStatus()
    }
  }
  throw new Error('expected a refusal')
}

describe('text', () => {
  /** Ordinary text of the longest accepted length passes, and is returned as it is. */
  it('accepts non-empty text up to the longest length', () => {
    expect(text('tenantId', 'tenant-1')).toBe('tenant-1')
    expect(text('tenantId', 'a'.repeat(MAX_TEXT_LENGTH))).toHaveLength(MAX_TEXT_LENGTH)
    expect(text('tenantId', 'a')).toBe('a')
  })

  /** Text outside the basic plane is kept: a surrogate pair is one character, only a lone half is refused. */
  it('accepts a well-formed surrogate pair and non-Latin text', () => {
    expect(text('tenantId', 'a\ud83d\ude00b')).toBe('a\ud83d\ude00b')
    expect(text('tenantId', 'locação-日本')).toBe('locação-日本')
  })

  /** Each way to fail is an invalid query that names the argument. */
  it.each([
    ['an empty string', ''],
    ['a string above the longest length', 'a'.repeat(MAX_TEXT_LENGTH + 1)],
    ['a string with a NUL', 'a\u0000b'],
    ['a string with a line feed', 'a\nb'],
    ['a string with a DEL', 'a\u007fb'],
    ['a string with a C1 control', 'a\u0085b'],
    ['a string with a right-to-left override', 'a\u202eb'],
    ['a string with a zero-width space', 'a\u200bb'],
    ['a string with a word joiner', 'a\u2060b'],
    ['a string with a byte order mark', 'a\ufeffb'],
    ['a string with a line separator', 'a\u2028b'],
    ['a string with a paragraph separator', 'a\u2029b'],
    ['a string with a lone high surrogate', 'a\ud800b'],
    ['a string with a lone low surrogate', 'a\udc00b'],
    ['a number', 7],
    ['undefined', undefined],
    ['null', null],
    ['an object', { toString: () => 'x' }]
  ])('refuses %s', (_name, value) => {
    expect(refusal(() => text('tenantId', value))).toEqual({
      code: 'AI_TOKENS_INVALID_QUERY',
      argument: 'tenantId',
      status: 400
    })
  })
})

describe('owner', () => {
  /** Each owner kind is accepted, and the result is a new object. */
  it.each(['tenant', 'team', 'user'] as const)('accepts a %s owner as a copy', (type) => {
    const given = { type, id: 'o-1' }
    const result = owner(given)
    expect(result).toEqual({ type, id: 'o-1' })
    expect(result).not.toBe(given)
  })

  /** An unknown kind, a missing owner or a bad id names the member that failed. */
  it.each([
    ['an unknown kind', { type: 'admin', id: 'o-1' }, 'owner.type'],
    ['a kind that is not text', { type: 1, id: 'o-1' }, 'owner.type'],
    ['no kind', { id: 'o-1' }, 'owner.type'],
    ['no owner', undefined, 'owner.type'],
    ['a null owner', null, 'owner.type'],
    ['an empty id', { type: 'user', id: '' }, 'owner.id'],
    ['a missing id', { type: 'user' }, 'owner.id']
  ])('refuses %s', (_name, value, argument) => {
    expect(refusal(() => owner(value))).toEqual({
      code: 'AI_TOKENS_INVALID_QUERY',
      argument,
      status: 400
    })
  })
})

describe('pageLimit', () => {
  /** An omitted limit is the default, and a limit inside the range is kept, at both ends. */
  it('uses the default and accepts 1 through the maximum', () => {
    expect(pageLimit(undefined, bounds())).toBe(20)
    expect(pageLimit(1, bounds())).toBe(1)
    expect(pageLimit(100, bounds())).toBe(100)
  })

  /** A value that is not a positive safe integer is malformed, not too large. */
  it.each([
    ['zero', 0],
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['an unsafe integer', 2 ** 53],
    ['a numeric string', '10'],
    ['null', null]
  ])('refuses %s as an invalid limit', (_name, value) => {
    expect(refusal(() => pageLimit(value, bounds()))).toEqual({
      code: 'AI_TOKENS_INVALID_QUERY',
      argument: 'limit',
      status: 400
    })
  })

  /** A limit above the maximum is refused, never lowered to it. */
  it('refuses a limit above the maximum with the limit code', () => {
    expect(refusal(() => pageLimit(101, bounds()))).toEqual({
      code: 'AI_TOKENS_LIMIT_EXCEEDED',
      argument: 'limit',
      status: 400
    })
  })
})

describe('window', () => {
  const from = new Date('2026-01-01T00:00:00.000Z')

  /** A span of one millisecond and one of exactly the ceiling both pass, and the ends are copies. */
  it('accepts a span from one millisecond up to the ceiling', () => {
    const to = new Date(from.getTime() + 1000)
    const result = window(from, to, bounds())
    expect(result.from.getTime()).toBe(from.getTime())
    expect(result.to.getTime()).toBe(to.getTime())
    expect(result.from).not.toBe(from)
    expect(result.to).not.toBe(to)
    expect(window(from, new Date(from.getTime() + 1), bounds()).to.getTime()).toBe(
      from.getTime() + 1
    )
  })

  /** An end that is not a real instant, or an empty or reversed window, is malformed. */
  it.each([
    ['an invalid start', new Date(Number.NaN), new Date(from.getTime() + 5), 'from'],
    ['an invalid end', from, new Date(Number.NaN), 'to'],
    ['a start that is not a Date', from.toISOString(), new Date(from.getTime() + 5), 'from'],
    ['an end that is not a Date', from, from.getTime() + 5, 'to'],
    ['an empty window', from, new Date(from.getTime()), 'from'],
    ['a reversed window', new Date(from.getTime() + 5), from, 'from']
  ])('refuses %s', (_name, start, end, argument) => {
    expect(refusal(() => window(start, end, bounds()))).toEqual({
      code: 'AI_TOKENS_INVALID_QUERY',
      argument,
      status: 400
    })
  })

  /** A Date made in another realm (a vm context, a test runner) is an instant like any other. */
  it('takes the ends of a window made in another realm', () => {
    const start = runInNewContext(`new Date(${String(from.getTime())})`) as Date
    const end = runInNewContext(`new Date(${String(from.getTime() + 5)})`) as Date
    expect(window(start, end, bounds()).to.getTime()).toBe(from.getTime() + 5)
  })

  /** A span one millisecond over the ceiling is refused with the limit code. */
  it('refuses a span above the ceiling', () => {
    expect(refusal(() => window(from, new Date(from.getTime() + 1001), bounds()))).toEqual({
      code: 'AI_TOKENS_LIMIT_EXCEEDED',
      argument: 'to',
      status: 400
    })
  })
})

describe('params', () => {
  /** An object is the parameters of a read; anything else is refused naming `params`. */
  it('accepts an object and refuses null, an array and a scalar', () => {
    const given = { a: 1 }
    expect(params(given)).toBe(given)
    for (const bad of [null, undefined, [], 'x', 1]) {
      expect(refusal(() => params(bad))).toEqual({
        code: 'AI_TOKENS_INVALID_QUERY',
        argument: 'params',
        status: 400
      })
    }
  })
})

describe('abortSignal', () => {
  /** No signal is fine; a real one is returned; a lookalike is refused. */
  it('accepts none or an AbortSignal and refuses anything else', () => {
    const signal = new AbortController().signal
    expect(abortSignal(undefined)).toBeUndefined()
    expect(abortSignal(signal)).toBe(signal)
    expect(refusal(() => abortSignal({ aborted: false })).argument).toBe('signal')
  })
})

describe('range', () => {
  /** Neither end, one end, or both: each end given comes back as a new date. */
  it('accepts neither, one or both ends', () => {
    const from = new Date(100)
    const to = new Date(200)
    expect(range(undefined, undefined, bounds())).toEqual({})
    expect(range(from, undefined, bounds())).toEqual({ from })
    expect(range(undefined, to, bounds())).toEqual({ to })
    const both = range(from, to, bounds())
    expect(both).toEqual({ from, to })
    expect(both.from).not.toBe(from)
  })

  /** One end must still be a valid date, and two ends are held to the window. */
  it('refuses a bad end and a bad window', () => {
    expect(refusal(() => range('nope', undefined, bounds())).argument).toBe('from')
    expect(refusal(() => range(undefined, new Date(Number.NaN), bounds())).argument).toBe('to')
    expect(refusal(() => range(new Date(5), new Date(5), bounds())).code).toBe(
      'AI_TOKENS_INVALID_QUERY'
    )
    expect(refusal(() => range(new Date(0), new Date(5000), bounds())).code).toBe(
      'AI_TOKENS_LIMIT_EXCEEDED'
    )
  })
})

describe('kinds', () => {
  /** None given means no filter; known kinds come back in the order of the list of kinds. */
  it('accepts none or distinct known kinds, in the canonical order', () => {
    expect(kinds(undefined)).toBeUndefined()
    expect(kinds(['debit', 'grant'])).toEqual(['grant', 'debit'])
  })

  /** An empty list, a duplicate, an unknown kind and a non-list are all refused. */
  it('refuses an empty list, a duplicate, an unknown kind and a non-list', () => {
    for (const bad of [[], ['grant', 'grant'], ['nope'], 'grant', null]) {
      expect(refusal(() => kinds(bad)).argument).toBe('kinds')
    }
  })
})

describe('order', () => {
  /** Newest first is the default; the two words are accepted; anything else is refused. */
  it('defaults to desc and accepts asc and desc only', () => {
    expect(order(undefined)).toBe('desc')
    expect(order('asc')).toBe('asc')
    expect(order('desc')).toBe('desc')
    expect(refusal(() => order('up')).argument).toBe('order')
  })
})

describe('expiringWithin', () => {
  /** The default is 30 days; a whole number of milliseconds from 1 to 366 days is accepted. */
  it('defaults to 30 days and accepts 1 ms to 366 days', () => {
    expect(expiringWithin(undefined)).toBe(DEFAULT_EXPIRING_WITHIN_MS)
    expect(expiringWithin(1)).toBe(1)
    expect(expiringWithin(366 * 86_400_000)).toBe(366 * 86_400_000)
  })

  /** Zero, a fraction, a larger value and a non-number are refused. */
  it('refuses zero, a fraction, more than 366 days and a non-number', () => {
    for (const bad of [0, 1.5, 366 * 86_400_000 + 1, '5', Number.NaN]) {
      expect(refusal(() => expiringWithin(bad)).argument).toBe('expiringWithinMs')
    }
  })
})

describe('ownerType', () => {
  /** No filter, or one of the three kinds a wallet owner has; `key` owns no wallet. */
  it('accepts none, tenant, team and user and refuses key and the rest', () => {
    expect(ownerType(undefined)).toBeUndefined()
    expect(ownerType('team')).toBe('team')
    expect(refusal(() => ownerType('key')).argument).toBe('ownerType')
    expect(refusal(() => ownerType(3)).argument).toBe('ownerType')
  })
})

describe('beforeEnd', () => {
  /** An exclusive end becomes the last millisecond a store's inclusive end may hold, and the argument is left alone. */
  it('is one millisecond before the end and leaves the end as it was', () => {
    const end = new Date('2026-02-02T00:00:00.000Z')
    expect(beforeEnd(end).toISOString()).toBe('2026-02-01T23:59:59.999Z')
    expect(end.toISOString()).toBe('2026-02-02T00:00:00.000Z')
  })
})

describe('asQuery', () => {
  it('answers a marked configuration refusal as a bad query naming the argument', async () => {
    const marked = markCallerRefusal(new AiTokensException('AI_TOKENS_INVALID_CONFIG'), 'limit')
    const error = await asQuery(() => Promise.reject(marked)).catch((e: unknown) => e)
    const body = (error as AiTokensException).getResponse() as {
      error: { code: string; details?: unknown }
    }
    expect([body.error.code, body.error.details]).toEqual([
      'AI_TOKENS_INVALID_QUERY',
      { argument: 'limit' }
    ])
  })

  it('passes what it answers, an unmarked refusal, a marked one of another code and a marked non-library error', async () => {
    await expect(asQuery(() => Promise.resolve(7))).resolves.toBe(7)
    const unmarked = new AiTokensException('AI_TOKENS_INVALID_CONFIG')
    await expect(asQuery(() => Promise.reject(unmarked))).rejects.toBe(unmarked)
    const other = markCallerRefusal(new AiTokensException('AI_TOKENS_LIMIT_EXCEEDED'), 'limit')
    await expect(asQuery(() => Promise.reject(other))).rejects.toBe(other)
    const plain = markCallerRefusal(new Error('boom'), 'limit')
    await expect(asQuery(() => Promise.reject(plain))).rejects.toBe(plain)
  })
})
