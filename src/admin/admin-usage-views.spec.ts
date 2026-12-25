/**
 * @fileoverview The views of the usage reads: the totals of an empty answer, a group that names only the dimensions asked for, and a group
 * whose key is shorter than its dimensions.
 * @layer test
 */

import type { UsageSummary } from '@bymax-one/nest-ai-tokens'
import { groupView, totalsView } from './admin-usage-views'

/** A summary row with distinct figures, so a view that swaps two shows. */
function row(): UsageSummary {
  return {
    group: { feature: 'f', model: 'm', provider: 'p' },
    records: 1,
    totalTokens: 2,
    tokens: {
      input: 11,
      output: 13,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      reasoning: 0,
      audioIn: 0,
      audioOut: 0,
      imageIn: 0,
      imageOut: 0
    },
    rawCostNanoUsd: 3n,
    surchargeNanoUsd: 4n,
    billedCostNanoUsd: 7n,
    cacheSavingsNanoUsd: 5n
  }
}

describe('totalsView', () => {
  /** Money is written as text, and no figure is mixed with another. */
  it('writes each figure under its own name, money as text', () => {
    expect(totalsView(row(), undefined)).toEqual({
      calls: 1,
      inputTokens: 11,
      outputTokens: 13,
      totalTokens: 2,
      rawCostNanoUsd: '3',
      surchargeNanoUsd: '4',
      billedCostNanoUsd: '7',
      billedCostCredits: null,
      cacheSavingsNanoUsd: '5'
    })
  })

  /** Credits are the billed cost only, cut and not rounded, at the digits asked for. */
  it('writes the billed cost in credits when it is given the rate and the digits', () => {
    expect(totalsView(row(), { rate: 2n, decimals: 3 }).billedCostCredits).toBe('3.500')
    expect(totalsView(row(), { rate: 4n, decimals: 0 }).billedCostCredits).toBe('1')
  })

  /** No row means nothing matched: zeros, not absence. */
  it('is zero without a row', () => {
    expect(totalsView(undefined, undefined)).toEqual({
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      rawCostNanoUsd: '0',
      surchargeNanoUsd: '0',
      billedCostNanoUsd: '0',
      billedCostCredits: null,
      cacheSavingsNanoUsd: '0'
    })
    expect(totalsView(undefined, { rate: 2n, decimals: 2 }).billedCostCredits).toBe('0.00')
  })
})

describe('groupView', () => {
  /** Only the dimensions asked for appear, whatever else the row's group holds. */
  it('names only the requested dimensions', () => {
    expect(groupView(row(), ['f', 'm'], ['feature', 'model'], undefined).group).toEqual({
      feature: 'f',
      model: 'm'
    })
  })

  /** A key shorter than the dimensions leaves the missing value as empty text. */
  it('reads a missing key value as empty text', () => {
    expect(groupView(row(), ['f'], ['feature', 'model'], undefined).group).toEqual({
      feature: 'f',
      model: ''
    })
  })
})
