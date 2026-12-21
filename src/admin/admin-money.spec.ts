/**
 * @fileoverview The money text of the admin views: the integer text of nano-USD and the credit figure cut to a number of digits, with
 * values far above what a floating-point number holds exactly.
 * @layer test
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { creditsText, nanoUsdText } from './admin-money'

describe('nanoUsdText', () => {
  /** An amount beyond 2^53 keeps every digit, and a negative one keeps its sign. */
  it('writes every digit of a large or negative amount', () => {
    expect(nanoUsdText(9_007_199_254_740_993n)).toBe('9007199254740993')
    expect(nanoUsdText(-1500n)).toBe('-1500')
    expect(nanoUsdText(0n)).toBe('0')
  })
})

describe('creditsText', () => {
  const RATE = 1_000_000n

  /** A whole and a fractional amount are written with exactly the asked digits. */
  it('writes the digits asked for', () => {
    expect(creditsText(12_500_000n, RATE, 6)).toBe('12.500000')
    expect(creditsText(12_500_000n, RATE, 2)).toBe('12.50')
    expect(creditsText(12_500_000n, RATE, 0)).toBe('12')
    expect(creditsText(0n, RATE, 3)).toBe('0.000')
    expect(creditsText(1n, RATE, 6)).toBe('0.000001')
    expect(creditsText(1_000_001n, RATE, 9)).toBe('1.000001000')
  })

  /** The figure is cut, never rounded up, so it never shows more than the amount holds. */
  it('cuts the figure and never rounds up', () => {
    expect(creditsText(1_999_999n, RATE, 3)).toBe('1.999')
    expect(creditsText(999_999n, RATE, 0)).toBe('0')
    expect(creditsText(5n, 3n, 4)).toBe('1.6666')
  })

  /** A negative amount keeps its sign, and one that cuts to zero shows as zero without a sign. */
  it('keeps the sign of a negative amount and drops it on a zero figure', () => {
    expect(creditsText(-12_500_000n, RATE, 6)).toBe('-12.500000')
    expect(creditsText(-1n, RATE, 3)).toBe('0.000')
    expect(creditsText(-999_999n, RATE, 0)).toBe('0')
    expect(creditsText(-1_000_000n, RATE, 0)).toBe('-1')
    expect(creditsText(-1_001n, RATE, 3)).toBe('-0.001')
  })

  /** An amount above 2^53 is exact, where a floating-point division would lose digits. */
  it('is exact above 2^53', () => {
    expect(creditsText(9_007_199_254_740_993_000_000n, RATE, 6)).toBe('9007199254740993.000000')
    expect(creditsText(123_456_789_012_345_678_901n, 1n, 0)).toBe('123456789012345678901')
  })

  /** A rate that is zero or negative is a configuration fault and is refused, not divided by. */
  it.each([[0n], [-1n]])('refuses the rate %p', (rate) => {
    try {
      creditsText(1n, rate, 6)
    } catch (error) {
      expect(error).toBeInstanceOf(AiTokensException)
      const body = (error as AiTokensException).getResponse() as {
        error: { code: string; details: { reason: string } }
      }
      expect(body.error.code).toBe('AI_TOKENS_INVALID_CONFIG')
      expect(body.error.details.reason).toBe('the credit rate must be above zero')
      return
    }
    throw new Error('expected a refusal')
  })

  /** A digit count outside 0 to 9, or one that is not an integer, is a refusal and never reaches the power. */
  it.each([[-1], [10], [1.5], [Number.NaN], [Number.POSITIVE_INFINITY], [1e9]])(
    'refuses %p decimals',
    (decimals) => {
      try {
        creditsText(1n, RATE, decimals)
      } catch (error) {
        const body = (error as AiTokensException).getResponse() as {
          error: { code: string; details: { reason: string } }
        }
        expect(body.error.code).toBe('AI_TOKENS_INVALID_CONFIG')
        expect(body.error.details.reason).toBe('decimals must be an integer from 0 to 9')
        return
      }
      throw new Error('expected a refusal')
    }
  )

  /** Both ends of the range are accepted. */
  it('accepts 0 and 9 decimals', () => {
    expect(creditsText(1_500_000n, RATE, 0)).toBe('1')
    expect(creditsText(1n, RATE, 9)).toBe('0.000001000')
  })
})
