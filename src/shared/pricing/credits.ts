/**
 * @fileoverview Exact credit ↔ nano-USD conversion in `bigint`. A credit is a presentation unit worth
 * `creditRateNanoUsd` nano-USD (`wallets.creditRateNanoUsd`, default one USD). Neither helper goes through
 * `Number`, `parseFloat` or `toFixed`, so a value above 2^53 stays exact.
 * @layer shared
 */

/** Largest number of fractional digits a credits string carries (one per nano-USD digit). */
const MAX_DECIMALS = 9

/** Default number of fractional digits of {@link nanoUsdToCredits}. */
const DEFAULT_CREDIT_DECIMALS = 6

/** The plain decimal grammar of a credits string: optional leading `-`, 1–21 integer digits, up to 9 fractional. */
const CREDITS_PATTERN = /^-?[0-9]{1,21}(?:\.[0-9]{1,9})?$/

/** Refuse anything but a `bigint` rate of at least 1, naming the function in the message. */
function assertRate(fn: string, rate: unknown): asserts rate is bigint {
  if (typeof rate !== 'bigint') {
    throw new TypeError(`${fn}: creditRateNanoUsd must be a bigint`)
  }
  if (rate < 1n) {
    throw new RangeError(`${fn}: creditRateNanoUsd must be at least 1`)
  }
}

/**
 * Convert nano-USD to credits as a fixed-width decimal string, in exact `bigint` math. The result is rounded half
 * away from zero at `decimals` fractional digits, and a value that rounds to zero carries no sign.
 *
 * @param nanoUsd The amount in nano-USD (may be negative).
 * @param creditRateNanoUsd Nano-USD per credit; a `bigint` of at least 1.
 * @param decimals Fractional digits of the result, an integer in `[0, 9]`. Default `6`.
 * @returns The credits, e.g. `"12.500000"`.
 * @throws {TypeError} When `nanoUsd` or `creditRateNanoUsd` is not a `bigint`, or `decimals` is not a safe integer.
 * @throws {RangeError} When `creditRateNanoUsd` is below 1 or `decimals` is outside `[0, 9]`.
 * @example
 * nanoUsdToCredits(12_500_000_000n, 1_000_000_000n) // '12.500000'
 */
export function nanoUsdToCredits(
  nanoUsd: bigint,
  creditRateNanoUsd: bigint,
  decimals: number = DEFAULT_CREDIT_DECIMALS
): string {
  if (typeof nanoUsd !== 'bigint') {
    throw new TypeError('nanoUsdToCredits: nanoUsd must be a bigint')
  }
  assertRate('nanoUsdToCredits', creditRateNanoUsd)
  if (!Number.isSafeInteger(decimals)) {
    throw new TypeError('nanoUsdToCredits: decimals must be a safe integer')
  }
  if (decimals < 0 || decimals > MAX_DECIMALS) {
    throw new RangeError('nanoUsdToCredits: decimals must be an integer in [0, 9]')
  }

  const text = nanoUsd.toString()
  const negative = text.startsWith('-')
  const magnitude = BigInt(negative ? text.slice(1) : text)
  const scale = 10n ** BigInt(decimals)
  // floor(|n| · 10^d / rate + 1/2): round half away from zero on the magnitude.
  const units = (2n * magnitude * scale + creditRateNanoUsd) / (2n * creditRateNanoUsd)

  const whole = units / scale
  const fraction = units % scale
  const fractionText = decimals > 0 ? `.${fraction.toString().padStart(decimals, '0')}` : ''
  return `${negative && units !== 0n ? '-' : ''}${whole.toString()}${fractionText}`
}

/**
 * Convert a decimal credits string to nano-USD, in exact `bigint` math. Only the plain grammar is read: an
 * optional leading `-`, 1–21 integer digits and up to 9 fractional digits. An exponent, a `+`, white space or a
 * bare `.` is refused, and so is a value that does not land on a whole nano-USD (it is never rounded).
 *
 * @param credits The credits as a decimal string, e.g. `"12.5"`.
 * @param creditRateNanoUsd Nano-USD per credit; a `bigint` of at least 1.
 * @returns The amount in nano-USD.
 * @throws {TypeError} When `credits` is not a string or `creditRateNanoUsd` is not a `bigint`.
 * @throws {RangeError} When `credits` is not a plain decimal number, does not land on a whole nano-USD, or the rate is below 1.
 * @example
 * creditsToNanoUsd('12.5', 1_000_000_000n) // 12_500_000_000n
 */
export function creditsToNanoUsd(credits: string, creditRateNanoUsd: bigint): bigint {
  if (typeof credits !== 'string') {
    throw new TypeError('creditsToNanoUsd: credits must be a string')
  }
  assertRate('creditsToNanoUsd', creditRateNanoUsd)
  if (!CREDITS_PATTERN.test(credits)) {
    throw new RangeError('creditsToNanoUsd: credits must be a plain decimal number')
  }
  const dot = credits.indexOf('.')
  const fractionLength = dot === -1 ? 0 : credits.length - dot - 1
  // BigInt() reads the leading `-` itself, so the sign rides through the exact division below.
  const scaled = BigInt(credits.replace('.', '')) * creditRateNanoUsd
  const divisor = 10n ** BigInt(fractionLength)
  if (scaled % divisor !== 0n) {
    throw new RangeError('creditsToNanoUsd: credits does not land on a whole nano-USD')
  }
  return scaled / divisor
}
