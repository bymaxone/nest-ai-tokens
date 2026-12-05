/**
 * @fileoverview Normalizer for the AWS Bedrock Converse `usage` shape. Cache
 * writes come either as a single `cacheWriteInputTokens` total (defaulting to the
 * 5-minute category) or split across `cacheDetails[]` TTL entries (spec §5.3).
 * Model ids like `us.anthropic.claude-…-v1:0` are region-prefixed and are
 * resolved downstream (spec §6.6).
 * @layer shared
 */

import type { NormalizedUsage } from '../types/normalized-usage'
import {
  buildUsage,
  detailsArray,
  detailsObject,
  num,
  readResponse,
  requireNum,
  str,
  sumCounts
} from './usage-fields'

/** Split Bedrock cache-write tokens into 5-minute and 1-hour categories. */
function splitCacheWrite(usage: Record<string, unknown>): {
  cacheWrite5mTokens: number
  cacheWrite1hTokens: number
} {
  const details = detailsArray(usage.cacheDetails, 'bedrock-converse', 'usage.cacheDetails')
  if (details === undefined || details.length === 0) {
    // An unsplit total, or a total next to a split that lists nothing, defaults to the 5-minute cache.
    return { cacheWrite5mTokens: num(usage.cacheWriteInputTokens), cacheWrite1hTokens: 0 }
  }
  let cacheWrite5mTokens = 0
  let cacheWrite1hTokens = 0
  for (const item of details) {
    const entry = detailsObject(item, 'bedrock-converse', 'usage.cacheDetails[]')
    if (entry === undefined)
      throw new Error('bedrock-converse: "usage.cacheDetails[]" must be an object')
    const count = num(entry.cacheWriteInputTokens)
    if (str(entry.ttl) === '1h') cacheWrite1hTokens = sumCounts(cacheWrite1hTokens, count)
    else cacheWrite5mTokens = sumCounts(cacheWrite5mTokens, count)
  }
  const total = usage.cacheWriteInputTokens
  // A total next to a split is the same tokens twice: the two must agree.
  if (
    total !== undefined &&
    total !== null &&
    num(total) !== sumCounts(cacheWrite5mTokens, cacheWrite1hTokens)
  ) {
    throw new Error(
      'bedrock-converse: "usage.cacheWriteInputTokens" and the entries of "usage.cacheDetails" differ'
    )
  }
  return { cacheWrite5mTokens, cacheWrite1hTokens }
}

/**
 * Normalize a Bedrock Converse response into {@link NormalizedUsage}.
 *
 * @param raw The provider response object (with a nested `usage`).
 * @returns The canonical usage.
 * @throws {Error} When the `usage` object or its required token fields are absent.
 * @example
 * normalizeBedrockConverseUsage({ model: 'us.anthropic.claude', usage: { inputTokens: 100, outputTokens: 40 } })
 */
export function normalizeBedrockConverseUsage(raw: unknown): NormalizedUsage {
  const { response, usage } = readResponse(raw, 'bedrock-converse')
  const inputTokens = requireNum(usage.inputTokens, 'bedrock-converse', 'usage.inputTokens')
  const outputTokens = requireNum(usage.outputTokens, 'bedrock-converse', 'usage.outputTokens')
  const { cacheWrite5mTokens, cacheWrite1hTokens } = splitCacheWrite(usage)

  return buildUsage({
    provider: 'bedrock',
    model: str(response.model) ?? '',
    operation: 'chat',
    inputTokens,
    outputTokens,
    cacheReadTokens: num(usage.cacheReadInputTokens),
    cacheWrite5mTokens,
    cacheWrite1hTokens,
    raw: usage
  })
}
