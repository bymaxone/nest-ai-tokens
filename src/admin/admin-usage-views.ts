/**
 * @fileoverview The views of the usage reads. Money is written by {@link nanoUsdText} only and an instant is its ISO text. A record view
 * leaves out the idempotency key, the request id, the correlation id and the hash chain, which name no business fact and reach no screen.
 * @layer admin
 */

import type { UsageRecord, UsageSummary } from '@bymax-one/nest-ai-tokens'
import { creditsText, nanoUsdText } from './admin-money'
import type { CreditFormat } from './admin-reads-common'
import type { UsageGroupView, UsageRecordView, UsageTotalsView } from './admin-views.types'

/** The billed cost in credits, or `null` while wallets are off and a credit has no value. */
function billedCredits(nanoUsd: bigint, format: CreditFormat | undefined): string | null {
  return format === undefined ? null : creditsText(nanoUsd, format.rate, format.decimals)
}

/**
 * The totals of one summary row.
 *
 * @param row A row of the store's summary, or `undefined` when the filter matched nothing.
 * @param format The credit figures, or `undefined` while wallets are off.
 * @returns The totals; all zero for no row.
 */
export function totalsView(
  row: UsageSummary | undefined,
  format: CreditFormat | undefined
): UsageTotalsView {
  if (row === undefined) {
    return {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      rawCostNanoUsd: '0',
      surchargeNanoUsd: '0',
      billedCostNanoUsd: '0',
      billedCostCredits: billedCredits(0n, format),
      cacheSavingsNanoUsd: '0'
    }
  }
  return {
    calls: row.records,
    inputTokens: row.tokens.input,
    outputTokens: row.tokens.output,
    totalTokens: row.totalTokens,
    rawCostNanoUsd: nanoUsdText(row.rawCostNanoUsd),
    surchargeNanoUsd: nanoUsdText(row.surchargeNanoUsd),
    billedCostNanoUsd: nanoUsdText(row.billedCostNanoUsd),
    billedCostCredits: billedCredits(row.billedCostNanoUsd, format),
    cacheSavingsNanoUsd: nanoUsdText(row.cacheSavingsNanoUsd)
  }
}

/**
 * The view of one group.
 *
 * @param row A row of the store's summary.
 * @param key The value of each dimension asked for, in the order asked.
 * @param dimensions The dimensions asked for.
 * @param format The credit figures, or `undefined` while wallets are off.
 * @returns The view; only the dimensions asked for are copied from the store's group.
 */
export function groupView(
  row: UsageSummary,
  key: readonly string[],
  dimensions: readonly string[],
  format: CreditFormat | undefined
): UsageGroupView {
  return {
    group: Object.fromEntries(dimensions.map((dimension, index) => [dimension, key[index] ?? ''])),
    ...totalsView(row, format)
  }
}

function orNull<T>(value: T | undefined): T | null {
  return value === undefined ? null : value
}

/**
 * The view of one usage record.
 *
 * @param record What the store returned.
 * @returns The view.
 */
export function recordView(record: UsageRecord): UsageRecordView {
  return {
    id: record.id,
    tenantId: record.tenantId,
    occurredAt: record.occurredAt.toISOString(),
    createdAt: record.createdAt.toISOString(),
    scope: { type: record.scope.type, id: record.scope.id },
    beneficiary:
      record.beneficiary === undefined
        ? null
        : { type: record.beneficiary.type, id: record.beneficiary.id },
    feature: record.feature,
    provider: record.provider,
    model: record.model,
    requestedModel: orNull(record.requestedModel),
    operation: record.operation,
    serviceTier: record.serviceTier,
    tags: [...record.tags],
    tokens: {
      input: record.inputTokens,
      output: record.outputTokens,
      cacheRead: record.cacheReadTokens,
      cacheWrite5m: record.cacheWrite5mTokens,
      cacheWrite1h: record.cacheWrite1hTokens,
      reasoning: record.reasoningTokens,
      audioIn: record.audioInTokens,
      audioOut: record.audioOutTokens,
      imageIn: record.imageInTokens,
      imageOut: record.imageOutTokens,
      total: record.totalTokens
    },
    extraUnits: record.extraUnits === undefined ? null : { ...record.extraUnits },
    priceVersionId: record.priceVersionId,
    priceMissing: record.priceMissing,
    rawCostNanoUsd: nanoUsdText(record.rawCostNanoUsd),
    surchargeNanoUsd: nanoUsdText(record.surchargeNanoUsd),
    billedCostNanoUsd: nanoUsdText(record.billedCostNanoUsd),
    currency: record.currency,
    status: record.status,
    reversedByRecordId: orNull(record.reversedByRecordId),
    reversesRecordId: orNull(record.reversesRecordId),
    isSystemCost: record.isSystemCost,
    systemCostCategory: orNull(record.systemCostCategory),
    enforced: record.enforced
  }
}
