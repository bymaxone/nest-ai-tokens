/**
 * @fileoverview The usage export of a fixed set of groups, as the default file has always been written: the bytes below come from the
 * published package and are never regenerated from the source under test, so a change to the default file fails against them.
 * @layer test
 */

import type { UsageSummary } from '@bymax-one/nest-ai-tokens'

const NO_CACHE_OR_REASONING = {
  cacheRead: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  reasoning: 0,
  audioIn: 0,
  audioOut: 0,
  imageIn: 0,
  imageOut: 0
}

/** The groups the bytes were written for: a text a spreadsheet reads as a formula, a comma, a quote and an amount above 2^53. */
export const DEFAULT_EXPORT_GROUPS: readonly UsageSummary[] = [
  {
    group: { feature: 'chat', model: 'm1' },
    records: 3,
    totalTokens: 1500,
    tokens: { input: 900, output: 600, ...NO_CACHE_OR_REASONING },
    rawCostNanoUsd: 12_345_678n,
    surchargeNanoUsd: 2_469_135n,
    billedCostNanoUsd: 14_814_813n,
    cacheSavingsNanoUsd: 777n
  },
  {
    group: { feature: '=cmd|calc', model: 'm,2' },
    records: 1,
    totalTokens: 10,
    tokens: { input: 4, output: 6, ...NO_CACHE_OR_REASONING },
    rawCostNanoUsd: 5n,
    surchargeNanoUsd: 1n,
    billedCostNanoUsd: 6n,
    cacheSavingsNanoUsd: 0n
  },
  {
    group: { feature: 'say "hi"', model: 'm3' },
    records: 2,
    totalTokens: 40,
    tokens: { input: 30, output: 10, ...NO_CACHE_OR_REASONING },
    rawCostNanoUsd: 9_007_199_254_740_993n,
    surchargeNanoUsd: 0n,
    billedCostNanoUsd: 9_007_199_254_740_993n,
    cacheSavingsNanoUsd: 123n
  }
]

/** What the default export wrote for those groups: the key is `<wallets>/<dimensions>/<format>`. */
export const DEFAULT_EXPORT_BYTES: Readonly<Record<string, string>> = {
  'wallets-on/feature/csv':
    'feature,calls,totalTokens,rawCostNanoUsd,surchargeNanoUsd,billedCostNanoUsd,cacheSavingsNanoUsd\r\n"say ""hi""",2,40,9007199254740993,0,9007199254740993,123\r\nchat,3,1500,12345678,2469135,14814813,777\r\n\'=cmd|calc,1,10,5,1,6,0\r\n',
  'wallets-on/feature/json':
    '[{"feature":"say \\"hi\\"","calls":2,"totalTokens":40,"rawCostNanoUsd":"9007199254740993","surchargeNanoUsd":"0","billedCostNanoUsd":"9007199254740993","cacheSavingsNanoUsd":"123"},{"feature":"chat","calls":3,"totalTokens":1500,"rawCostNanoUsd":"12345678","surchargeNanoUsd":"2469135","billedCostNanoUsd":"14814813","cacheSavingsNanoUsd":"777"},{"feature":"=cmd|calc","calls":1,"totalTokens":10,"rawCostNanoUsd":"5","surchargeNanoUsd":"1","billedCostNanoUsd":"6","cacheSavingsNanoUsd":"0"}]',
  'wallets-on/model+feature/csv':
    'model,feature,calls,totalTokens,rawCostNanoUsd,surchargeNanoUsd,billedCostNanoUsd,cacheSavingsNanoUsd\r\nm3,"say ""hi""",2,40,9007199254740993,0,9007199254740993,123\r\nm1,chat,3,1500,12345678,2469135,14814813,777\r\n"m,2",\'=cmd|calc,1,10,5,1,6,0\r\n',
  'wallets-on/model+feature/json':
    '[{"model":"m3","feature":"say \\"hi\\"","calls":2,"totalTokens":40,"rawCostNanoUsd":"9007199254740993","surchargeNanoUsd":"0","billedCostNanoUsd":"9007199254740993","cacheSavingsNanoUsd":"123"},{"model":"m1","feature":"chat","calls":3,"totalTokens":1500,"rawCostNanoUsd":"12345678","surchargeNanoUsd":"2469135","billedCostNanoUsd":"14814813","cacheSavingsNanoUsd":"777"},{"model":"m,2","feature":"=cmd|calc","calls":1,"totalTokens":10,"rawCostNanoUsd":"5","surchargeNanoUsd":"1","billedCostNanoUsd":"6","cacheSavingsNanoUsd":"0"}]',
  'wallets-off/feature/csv':
    'feature,calls,totalTokens,rawCostNanoUsd,surchargeNanoUsd,billedCostNanoUsd,cacheSavingsNanoUsd\r\n"say ""hi""",2,40,9007199254740993,0,9007199254740993,123\r\nchat,3,1500,12345678,2469135,14814813,777\r\n\'=cmd|calc,1,10,5,1,6,0\r\n',
  'wallets-off/feature/json':
    '[{"feature":"say \\"hi\\"","calls":2,"totalTokens":40,"rawCostNanoUsd":"9007199254740993","surchargeNanoUsd":"0","billedCostNanoUsd":"9007199254740993","cacheSavingsNanoUsd":"123"},{"feature":"chat","calls":3,"totalTokens":1500,"rawCostNanoUsd":"12345678","surchargeNanoUsd":"2469135","billedCostNanoUsd":"14814813","cacheSavingsNanoUsd":"777"},{"feature":"=cmd|calc","calls":1,"totalTokens":10,"rawCostNanoUsd":"5","surchargeNanoUsd":"1","billedCostNanoUsd":"6","cacheSavingsNanoUsd":"0"}]',
  'wallets-off/model+feature/csv':
    'model,feature,calls,totalTokens,rawCostNanoUsd,surchargeNanoUsd,billedCostNanoUsd,cacheSavingsNanoUsd\r\nm3,"say ""hi""",2,40,9007199254740993,0,9007199254740993,123\r\nm1,chat,3,1500,12345678,2469135,14814813,777\r\n"m,2",\'=cmd|calc,1,10,5,1,6,0\r\n',
  'wallets-off/model+feature/json':
    '[{"model":"m3","feature":"say \\"hi\\"","calls":2,"totalTokens":40,"rawCostNanoUsd":"9007199254740993","surchargeNanoUsd":"0","billedCostNanoUsd":"9007199254740993","cacheSavingsNanoUsd":"123"},{"model":"m1","feature":"chat","calls":3,"totalTokens":1500,"rawCostNanoUsd":"12345678","surchargeNanoUsd":"2469135","billedCostNanoUsd":"14814813","cacheSavingsNanoUsd":"777"},{"model":"m,2","feature":"=cmd|calc","calls":1,"totalTokens":10,"rawCostNanoUsd":"5","surchargeNanoUsd":"1","billedCostNanoUsd":"6","cacheSavingsNanoUsd":"0"}]',
  'empty/feature/csv':
    'feature,calls,totalTokens,rawCostNanoUsd,surchargeNanoUsd,billedCostNanoUsd,cacheSavingsNanoUsd\r\n',
  'empty/feature/json': '[]',
  'empty/model+feature/csv':
    'model,feature,calls,totalTokens,rawCostNanoUsd,surchargeNanoUsd,billedCostNanoUsd,cacheSavingsNanoUsd\r\n',
  'empty/model+feature/json': '[]'
}
