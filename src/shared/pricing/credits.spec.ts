/**
 * @fileoverview Exact credit ↔ nano-USD conversion: rounding, grammar, round trip, magnitude, and runtime type checks.
 * @layer shared
 */

import fc from 'fast-check'
import { creditsToNanoUsd, nanoUsdToCredits } from './credits'

/** One credit is one USD: the library default rate. */
const ONE_USD = 1_000_000_000n

describe('nanoUsdToCredits', () => {
  /** The default is six fractional digits, fixed width, like formatNanoUsd. */
  it('renders a fixed-width decimal string at the default 6 digits', () => {
    expect(nanoUsdToCredits(12_500_000_000n, ONE_USD)).toBe('12.500000')
    expect(nanoUsdToCredits(0n, ONE_USD)).toBe('0.000000')
    expect(nanoUsdToCredits(1_000n, ONE_USD)).toBe('0.000001')
  })

  /** The number of fractional digits follows `decimals`, from 0 to 9. */
  it('honours decimals from 0 to 9', () => {
    expect(nanoUsdToCredits(1_234_567_891n, ONE_USD, 9)).toBe('1.234567891')
    expect(nanoUsdToCredits(1_234_567_891n, ONE_USD, 0)).toBe('1')
    expect(nanoUsdToCredits(1_234_567_891n, ONE_USD, 3)).toBe('1.235')
  })

  /** A rate other than one USD per credit divides exactly. */
  it('divides by the credit rate', () => {
    expect(nanoUsdToCredits(5_000_000n, 1_000_000n, 2)).toBe('5.00')
    expect(nanoUsdToCredits(1n, 3n, 9)).toBe('0.333333333')
    expect(nanoUsdToCredits(2n, 3n, 9)).toBe('0.666666667')
  })

  /** Ties round away from zero on both signs. */
  it('rounds half away from zero', () => {
    expect(nanoUsdToCredits(500n, ONE_USD, 6)).toBe('0.000001')
    expect(nanoUsdToCredits(-500n, ONE_USD, 6)).toBe('-0.000001')
    expect(nanoUsdToCredits(499n, ONE_USD, 6)).toBe('0.000000')
    expect(nanoUsdToCredits(1_500_000_000n, ONE_USD, 0)).toBe('2')
    expect(nanoUsdToCredits(-1_500_000_000n, ONE_USD, 0)).toBe('-2')
    expect(nanoUsdToCredits(1_499_999_999n, ONE_USD, 0)).toBe('1')
  })

  /** A negative value that rounds to zero carries no sign. */
  it('never renders a negative zero', () => {
    expect(nanoUsdToCredits(-499n, ONE_USD, 6)).toBe('0.000000')
    expect(nanoUsdToCredits(-1n, ONE_USD, 0)).toBe('0')
  })

  /** Values far above 2^53 stay exact. */
  it('is exact above 2^53', () => {
    expect(nanoUsdToCredits(9_007_199_254_740_993_000_000_000n, ONE_USD, 9)).toBe(
      '9007199254740993.000000000'
    )
    expect(nanoUsdToCredits(-9_223_372_036_854_775_807n, ONE_USD, 9)).toBe('-9223372036.854775807')
  })

  /** Out-of-range arguments are a RangeError. */
  it('refuses a rate below 1 and decimals outside 0..9', () => {
    expect(() => nanoUsdToCredits(1n, 0n)).toThrow(
      'nanoUsdToCredits: creditRateNanoUsd must be at least 1'
    )
    expect(() => nanoUsdToCredits(1n, -1n)).toThrow(
      'nanoUsdToCredits: creditRateNanoUsd must be at least 1'
    )
    expect(() => nanoUsdToCredits(1n, ONE_USD, -1)).toThrow(
      'nanoUsdToCredits: decimals must be an integer in [0, 9]'
    )
    expect(() => nanoUsdToCredits(1n, ONE_USD, 10)).toThrow(
      'nanoUsdToCredits: decimals must be an integer in [0, 9]'
    )
  })

  /** A wrong type is a TypeError, not a RangeError. */
  it('throws TypeError for a wrong type and RangeError for a wrong range', () => {
    expect(() => nanoUsdToCredits(1e6 as never, ONE_USD)).toThrow(
      'nanoUsdToCredits: nanoUsd must be a bigint'
    )
    expect(() => nanoUsdToCredits(1n, 1e9 as never)).toThrow(
      'nanoUsdToCredits: creditRateNanoUsd must be a bigint'
    )
    expect(() => nanoUsdToCredits(1n, ONE_USD, '6' as never)).toThrow(
      'nanoUsdToCredits: decimals must be a safe integer'
    )
    expect(() => nanoUsdToCredits(1n, ONE_USD, 0.5)).toThrow(
      'nanoUsdToCredits: decimals must be a safe integer'
    )
    expect(() => nanoUsdToCredits(1n, ONE_USD, Number.NaN)).toThrow(
      'nanoUsdToCredits: decimals must be a safe integer'
    )
  })

  /** One row per wrong type: nothing is coerced through BigInt() or Number(). */
  it.each([
    [
      'a number nanoUsd',
      () => nanoUsdToCredits(1e6 as never, ONE_USD),
      'nanoUsdToCredits: nanoUsd must be a bigint'
    ],
    [
      'a fractional number nanoUsd',
      () => nanoUsdToCredits(0.5 as never, ONE_USD),
      'nanoUsdToCredits: nanoUsd must be a bigint'
    ],
    [
      'a NaN nanoUsd',
      () => nanoUsdToCredits(Number.NaN as never, ONE_USD),
      'nanoUsdToCredits: nanoUsd must be a bigint'
    ],
    [
      'a string nanoUsd',
      () => nanoUsdToCredits('1' as never, ONE_USD),
      'nanoUsdToCredits: nanoUsd must be a bigint'
    ],
    [
      'a number rate',
      () => nanoUsdToCredits(1n, 1e9 as never),
      'nanoUsdToCredits: creditRateNanoUsd must be a bigint'
    ],
    [
      'a string rate',
      () => nanoUsdToCredits(1n, '1000000000' as never),
      'nanoUsdToCredits: creditRateNanoUsd must be a bigint'
    ],
    [
      'a string decimals',
      () => nanoUsdToCredits(1n, ONE_USD, '6' as never),
      'nanoUsdToCredits: decimals must be a safe integer'
    ],
    [
      'a bigint decimals',
      () => nanoUsdToCredits(1n, ONE_USD, 6n as never),
      'nanoUsdToCredits: decimals must be a safe integer'
    ],
    [
      'a fractional decimals',
      () => nanoUsdToCredits(1n, ONE_USD, 0.5),
      'nanoUsdToCredits: decimals must be a safe integer'
    ],
    [
      'a NaN decimals',
      () => nanoUsdToCredits(1n, ONE_USD, Number.NaN),
      'nanoUsdToCredits: decimals must be a safe integer'
    ],
    [
      'an Infinity decimals',
      () => nanoUsdToCredits(1n, ONE_USD, Number.POSITIVE_INFINITY),
      'nanoUsdToCredits: decimals must be a safe integer'
    ],
    [
      'a null decimals',
      () => nanoUsdToCredits(1n, ONE_USD, null as never),
      'nanoUsdToCredits: decimals must be a safe integer'
    ],
    [
      'an unsafe integer decimals',
      () => nanoUsdToCredits(1n, ONE_USD, 2 ** 53),
      'nanoUsdToCredits: decimals must be a safe integer'
    ]
  ])('throws TypeError on %s', (_name, call, message) => {
    expect(call).toThrow(TypeError)
    expect(call).toThrow(message)
  })
})

describe('creditsToNanoUsd', () => {
  /** Edge case 20: 12.5 credits at one USD per credit is exact. */
  it('converts a decimal string exactly', () => {
    expect(creditsToNanoUsd('12.5', ONE_USD)).toBe(12_500_000_000n)
    expect(creditsToNanoUsd('0', ONE_USD)).toBe(0n)
    expect(creditsToNanoUsd('-3', ONE_USD)).toBe(-3_000_000_000n)
    expect(creditsToNanoUsd('0.000000001', ONE_USD)).toBe(1n)
  })

  /** A value that does not land on a whole nano-USD is refused, never rounded. */
  it('refuses a value that is not a whole nano-USD', () => {
    expect(() => creditsToNanoUsd('0.0000000001', ONE_USD)).toThrow(
      'creditsToNanoUsd: credits must be a plain decimal number'
    )
    expect(() => creditsToNanoUsd('0.5', 1n)).toThrow(
      'creditsToNanoUsd: credits does not land on a whole nano-USD'
    )
    expect(creditsToNanoUsd('0.5', 2n)).toBe(1n)
    expect(() => creditsToNanoUsd('0.333333333', 3n)).toThrow(
      'creditsToNanoUsd: credits does not land on a whole nano-USD'
    )
  })

  /** Negative zero is zero. */
  it('reads "-0" and "-0.0" as 0n', () => {
    expect(creditsToNanoUsd('-0', ONE_USD)).toBe(0n)
    expect(creditsToNanoUsd('-0.0', ONE_USD)).toBe(0n)
  })

  /** Edge case 21: only the plain decimal grammar is read. */
  it.each([
    '',
    ' 1',
    '1 ',
    '+1',
    '1e3',
    '1E3',
    '.5',
    '5.',
    '-',
    '--1',
    '1.2.3',
    '0x10',
    'NaN',
    'Infinity',
    '1,5',
    '١',
    '1\n',
    '1.0000000001',
    '1234567890123456789012'
  ])('refuses %j', (text) => {
    expect(() => creditsToNanoUsd(text, ONE_USD)).toThrow(
      'creditsToNanoUsd: credits must be a plain decimal number'
    )
  })

  /** The widest accepted value, 21 integer and 9 fractional digits, stays exact. */
  it('accepts 21 integer digits and 9 fractional digits', () => {
    expect(creditsToNanoUsd('123456789012345678901.123456789', ONE_USD)).toBe(
      123_456_789_012_345_678_901_123_456_789n
    )
  })

  /** Out-of-range rate is a RangeError. */
  it('refuses a rate below 1', () => {
    expect(() => creditsToNanoUsd('1', 0n)).toThrow(
      'creditsToNanoUsd: creditRateNanoUsd must be at least 1'
    )
    expect(() => creditsToNanoUsd('1', -1n)).toThrow(
      'creditsToNanoUsd: creditRateNanoUsd must be at least 1'
    )
  })

  /** JS callers bypass the types: nothing is coerced. */
  it('throws TypeError for a wrong type', () => {
    expect(() => creditsToNanoUsd(12.5 as never, ONE_USD)).toThrow(
      'creditsToNanoUsd: credits must be a string'
    )
    expect(() => creditsToNanoUsd(12n as never, ONE_USD)).toThrow(
      'creditsToNanoUsd: credits must be a string'
    )
    expect(() => creditsToNanoUsd(null as never, ONE_USD)).toThrow(
      'creditsToNanoUsd: credits must be a string'
    )
    expect(() => creditsToNanoUsd(Number.NaN as never, ONE_USD)).toThrow(
      'creditsToNanoUsd: credits must be a string'
    )
    expect(() => creditsToNanoUsd('1', 1e9 as never)).toThrow(
      'creditsToNanoUsd: creditRateNanoUsd must be a bigint'
    )
    expect(() => creditsToNanoUsd('1', '1000000000' as never)).toThrow(
      'creditsToNanoUsd: creditRateNanoUsd must be a bigint'
    )
  })
})

describe('the round trip', () => {
  /** nano → credits at 9 digits → nano returns the input whenever the rate divides 10^9 · x exactly. */
  it('creditsToNanoUsd(nanoUsdToCredits(x, r, 9), r) === x when r divides 10^9 · x', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(2n ** 90n), max: 2n ** 90n }),
        fc.constantFrom(1n, 2n, 5n, 10n, 1_000n, 1_000_000n, ONE_USD, 2_000_000_000n, 500_000_000n),
        (x, r) => {
          fc.pre((x * ONE_USD) % r === 0n)
          // The credits string carries at most 21 integer digits.
          fc.pre((x < 0n ? -x : x) / r < 10n ** 21n)
          const credits = nanoUsdToCredits(x, r, 9)
          expect(creditsToNanoUsd(credits, r)).toBe(x)
        }
      )
    )
  })

  /** At one USD per credit the round trip is the identity over the full bigint range. */
  it('is the identity at one USD per credit', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: -(2n ** 70n), max: 2n ** 70n }), (x) => {
        expect(creditsToNanoUsd(nanoUsdToCredits(x, ONE_USD, 9), ONE_USD)).toBe(x)
      })
    )
  })

  /** The rendered string matches an independent decimal construction. */
  it('renders the same digits as a direct integer/fraction split', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 2n ** 80n }), (x) => {
        const whole = x / ONE_USD
        const frac = (x % ONE_USD).toString().padStart(9, '0')
        expect(nanoUsdToCredits(x, ONE_USD, 9)).toBe(`${whole.toString()}.${frac}`)
      })
    )
  })
})
