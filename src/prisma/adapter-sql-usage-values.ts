/**
 * @fileoverview The usage-record insert columns and their ordered value fragments, split out of
 * the row mappers so each file keeps one responsibility.
 * @layer prisma
 */

import type { NewUsageRecord } from '../shared'
import { jsonText } from '../server/utils/json-text'
import { identifiers, sql, type Sql } from './sql'
import { DB_NOW_SQL } from './adapter-sql-fragments'

/** The ordered column list for a usage insert (identifiers are trusted constants). */
export const USAGE_COLUMNS = [
  'id',
  'tenantId',
  'scopeType',
  'scopeId',
  'beneficiaryType',
  'beneficiaryId',
  'requestedBy',
  'provider',
  'model',
  'requestedModel',
  'operation',
  'serviceTier',
  'feature',
  'tags',
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWrite5mTokens',
  'cacheWrite1hTokens',
  'reasoningTokens',
  'audioInTokens',
  'audioOutTokens',
  'imageInTokens',
  'imageOutTokens',
  'totalTokens',
  'extraUnits',
  'priceVersionId',
  'rawCostNanoUsd',
  'surchargeNanoUsd',
  'billedCostNanoUsd',
  'markupMultiplier',
  'currency',
  'priceMissing',
  'status',
  'reversedByRecordId',
  'reversesRecordId',
  'idempotencyKey',
  'payloadHash',
  'correlationId',
  'requestId',
  'isSystemCost',
  'systemCostCategory',
  'enforced',
  'prevHash',
  'hash',
  'occurredAt',
  'createdAt',
  'updatedAt'
] as const

/** Build the ordered value fragments for a usage insert (aligned with {@link USAGE_COLUMNS}). */
export function usageValues(
  id: string,
  record: NewUsageRecord,
  payloadHash: string,
  prevHash: string | null,
  hash: string | null
): Sql[] {
  const extraUnits =
    record.extraUnits === undefined ? sql`NULL` : sql`${jsonText(record.extraUnits)}::jsonb`
  return [
    ...usageIdentityAndTokenValues(id, record),
    ...usageCostAndChainValues(record, extraUnits, payloadHash, prevHash, hash)
  ]
}

function usageIdentityAndTokenValues(id: string, record: NewUsageRecord): Sql[] {
  return [
    sql`${id}`,
    sql`${record.tenantId}`,
    sql`${record.scope.type}`,
    sql`${record.scope.id}`,
    sql`${record.beneficiary?.type ?? null}`,
    sql`${record.beneficiary?.id ?? null}`,
    sql`${record.requestedBy ?? null}`,
    sql`${record.provider}`,
    sql`${record.model}`,
    sql`${record.requestedModel ?? null}`,
    sql`${record.operation}`,
    sql`${record.serviceTier}`,
    sql`${record.feature}`,
    sql`${record.tags}::text[]`,
    sql`${record.inputTokens}`,
    sql`${record.outputTokens}`,
    sql`${record.cacheReadTokens}`,
    sql`${record.cacheWrite5mTokens}`,
    sql`${record.cacheWrite1hTokens}`,
    sql`${record.reasoningTokens}`,
    sql`${record.audioInTokens}`,
    sql`${record.audioOutTokens}`,
    sql`${record.imageInTokens}`,
    sql`${record.imageOutTokens}`,
    sql`${record.totalTokens}`
  ]
}

function usageCostAndChainValues(
  record: NewUsageRecord,
  extraUnits: Sql,
  payloadHash: string,
  prevHash: string | null,
  hash: string | null
): Sql[] {
  return [
    extraUnits,
    sql`${record.priceVersionId}`,
    sql`${record.rawCostNanoUsd}`,
    sql`${record.surchargeNanoUsd}`,
    sql`${record.billedCostNanoUsd}`,
    sql`${record.markupMultiplier}`,
    sql`${record.currency}`,
    sql`${record.priceMissing}`,
    sql`${record.status}`,
    sql`${record.reversedByRecordId ?? null}`,
    sql`${record.reversesRecordId ?? null}`,
    sql`${record.idempotencyKey}`,
    sql`${payloadHash}`,
    sql`${record.correlationId ?? null}`,
    sql`${record.requestId ?? null}`,
    sql`${record.isSystemCost}`,
    sql`${record.systemCostCategory ?? null}`,
    sql`${record.enforced}`,
    sql`${prevHash}`,
    sql`${hash}`,
    sql`${record.occurredAt}`,
    DB_NOW_SQL,
    DB_NOW_SQL
  ]
}

/** The identifier list `("id", "tenantId", …)` for a usage insert (trusted constants). */
export const USAGE_COLUMNS_SQL = identifiers(USAGE_COLUMNS)
