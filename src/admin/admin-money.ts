/**
 * @fileoverview Money of the admin views: a `bigint` of nano-USD written as a decimal string, and the credit figure beside it. Both use
 * integer arithmetic only, so no amount passes through a floating-point number.
 * @layer admin
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'

/**
 * An amount of nano-USD as the decimal text of its integer.
 *
 * @param nanoUsd The amount.
 * @returns For example `"-1500"`.
 */
export function nanoUsdText(nanoUsd: bigint): string {
  return nanoUsd.toString()
}

/**
 * An amount of nano-USD in credits, as decimal text with exactly `decimals` fractional digits. The figure is cut, not rounded: it
 * never shows more than the amount holds. A negative amount keeps its sign, and a negative amount that cuts to zero shows as zero.
 *
 * @param nanoUsd The amount.
 * @param creditRateNanoUsd The nano-USD one credit is worth; it must be above zero.
 * @param decimals The number of fractional digits, 0 to 9.
 * @returns For example `"12.500000"`.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when the rate is not above zero or `decimals` is not an integer from 0 to 9.
 */
export function creditsText(nanoUsd: bigint, creditRateNanoUsd: bigint, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 9) {
    throw new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, {
      reason: 'decimals must be an integer from 0 to 9'
    })
  }
  if (creditRateNanoUsd <= 0n) {
    throw new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, {
      reason: 'the credit rate must be above zero'
    })
  }
  const negative = nanoUsd.toString().startsWith('-')
  const magnitude = negative ? -nanoUsd : nanoUsd
  const scale = 10n ** BigInt(decimals)
  const scaled = (magnitude * scale) / creditRateNanoUsd
  const whole = scaled / scale
  const fraction = (scaled % scale).toString().padStart(decimals, '0')
  const body = decimals === 0 ? whole.toString() : `${whole.toString()}.${fraction}`
  return negative && scaled !== 0n ? `-${body}` : body
}
