/**
 * @fileoverview The rig the usage-report specs share: a full ledger append input, a report service over in-memory stores with the gpt-5
 * price seeded for cache savings, a stream collector, and the input and the row of a record whose every field differs.
 * @layer test
 */

import type { Readable } from 'node:stream'
import type { AiTokensErrorResponse, UsageRecord } from '../../src/shared'
import { InMemoryLedgerStore } from './in-memory-ledger-store'
import { InMemoryPricingStore } from './in-memory-pricing-store'
import type { ILedgerStore } from '../../src/server/interfaces'
import type { AiTokensException } from '../../src/server/errors'
import { LedgerService, type LedgerAppendInput } from '../../src/server/services/ledger.service'
import {
  UsageReportService,
  type UsageReportOptions
} from '../../src/server/services/usage-report.service'

/** Read the typed error code from a thrown `AiTokensException`. */
export function codeOf(error: unknown): string {
  return ((error as AiTokensException).getResponse() as AiTokensErrorResponse).error.code
}

/** Drain a readable stream to a single string. */
export async function collect(stream: Readable): Promise<string> {
  let out = ''
  for await (const chunk of stream) out += String(chunk)
  return out
}

export const PRICE_ID = 'price-gpt5'
export const FROM = new Date('2026-06-01T00:00:00.000Z')
export const TO = new Date('2026-07-01T00:00:00.000Z')

/** A full ledger append input; `over` replaces any field. */
export function appendInput(over: Partial<LedgerAppendInput> = {}): LedgerAppendInput {
  return {
    tenantId: 'tenant-1',
    scope: { type: 'user', id: 'u1' },
    provider: 'openai',
    model: 'gpt-5',
    operation: 'chat',
    serviceTier: 'standard',
    feature: 'chat.reply',
    tags: [],
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    reasoningTokens: 0,
    audioInTokens: 0,
    audioOutTokens: 0,
    imageInTokens: 0,
    imageOutTokens: 0,
    priceVersionId: PRICE_ID,
    rawCostNanoUsd: 6_250_000n,
    surchargeNanoUsd: 0n,
    billedCostNanoUsd: 6_250_000n,
    markupMultiplier: 1,
    currency: 'USD',
    priceMissing: false,
    status: 'posted',
    isSystemCost: false,
    enforced: false,
    occurredAt: new Date('2026-06-15T12:00:00.000Z'),
    ...over
  }
}

/** A report service over in-memory stores; seeds the gpt-5 price for cache savings. */
export function build(
  opts: {
    currency?: string
    fx?: UsageReportOptions['fx']
    maxExportRows?: number
    store?: ILedgerStore
  } = {}
): {
  service: UsageReportService
  ledger: LedgerService
  ledgerStore: InMemoryLedgerStore
  pricingStore: InMemoryPricingStore
  audits: { action: string; details: Record<string, unknown> }[]
} {
  const ledgerStore = new InMemoryLedgerStore()
  const pricingStore = new InMemoryPricingStore()
  const ledger = new LedgerService(ledgerStore)
  const options: UsageReportOptions = {
    currency: opts.currency ?? 'USD',
    fx: opts.fx,
    reporting: { maxExportRows: opts.maxExportRows ?? 1_000_000 }
  }
  const audits: { action: string; details: Record<string, unknown> }[] = []
  const service = new UsageReportService(
    opts.store ?? ledgerStore,
    pricingStore,
    options,
    (action, details) => void audits.push({ action, details })
  )
  return { service, ledger, ledgerStore, pricingStore, audits }
}

/** Seed the gpt-5 price ($1.25/M input, $0.125/M cache-read) so cache savings resolve. */
export async function seedPrice(pricingStore: InMemoryPricingStore): Promise<void> {
  await pricingStore.upsertPrice({
    provider: 'openai',
    model: 'gpt-5',
    operation: 'chat',
    serviceTier: 'standard',
    inputNanoUsdPerMillion: 1_250_000_000n,
    cacheReadNanoUsdPerMillion: 125_000_000n,
    outputNanoUsdPerMillion: 10_000_000_000n,
    effectiveFrom: new Date(0)
  })
}

export const FILTER = { tenantId: 'tenant-1', from: FROM, to: TO }

/** The append input of a record whose fields all differ, so each export column can be told from the others. */
export function everyFieldInput(): LedgerAppendInput {
  return appendInput({
    beneficiary: { type: 'team', id: 'ben-1' },
    requestedBy: 'actor-1',
    requestedModel: 'gpt-5-requested',
    tags: ['a', 'b'],
    inputTokens: 1,
    outputTokens: 2,
    cacheReadTokens: 3,
    cacheWrite5mTokens: 4,
    cacheWrite1hTokens: 5,
    reasoningTokens: 6,
    audioInTokens: 7,
    audioOutTokens: 8,
    imageInTokens: 9,
    imageOutTokens: 10,
    extraUnits: { web_search_requests: 11 },
    rawCostNanoUsd: 12n,
    surchargeNanoUsd: 13n,
    billedCostNanoUsd: 14n,
    markupMultiplier: 15,
    correlationId: 'corr-1',
    requestId: 'req-1',
    systemCostCategory: 'cat',
    isSystemCost: true
  })
}

/** The JSON row of the record `everyFieldInput` appends, as the export writes it. */
export function everyColumnRow(
  stored: Pick<UsageRecord, 'totalTokens' | 'idempotencyKey'> | undefined
): Record<string, unknown> {
  return {
    tenantId: 'tenant-1',
    scopeType: 'user',
    scopeId: 'u1',
    beneficiaryType: 'team',
    beneficiaryId: 'ben-1',
    requestedBy: 'actor-1',
    feature: 'chat.reply',
    tags: 'a;b',
    provider: 'openai',
    model: 'gpt-5',
    requestedModel: 'gpt-5-requested',
    operation: 'chat',
    serviceTier: 'standard',
    inputTokens: '1',
    outputTokens: '2',
    cacheReadTokens: '3',
    cacheWrite5mTokens: '4',
    cacheWrite1hTokens: '5',
    reasoningTokens: '6',
    audioInTokens: '7',
    audioOutTokens: '8',
    imageInTokens: '9',
    imageOutTokens: '10',
    totalTokens: String(stored?.totalTokens),
    extraUnits: '{"web_search_requests":11}',
    rawCostNanoUsd: '12',
    surchargeNanoUsd: '13',
    billedCostNanoUsd: '14',
    markupMultiplier: '15',
    currency: 'USD',
    priceMissing: 'false',
    occurredAt: '2026-06-15T12:00:00.000Z',
    idempotencyKey: stored?.idempotencyKey,
    correlationId: 'corr-1',
    requestId: 'req-1',
    isSystemCost: 'true',
    systemCostCategory: 'cat',
    enforced: 'false',
    status: 'posted'
  }
}
