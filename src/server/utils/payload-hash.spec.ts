/**
 * @fileoverview The payload hash that tells a replayed idempotency key from a conflicting one.
 * @layer server
 */

import type { NewUsageRecord } from '../../shared'
import { computePayloadHash } from './payload-hash'

/** Build a complete `NewUsageRecord`; `over` replaces any field under test. */
function makeRecord(over: Partial<NewUsageRecord> = {}): NewUsageRecord {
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
    totalTokens: 1500,
    priceVersionId: 'price-1',
    rawCostNanoUsd: 6_025_000n,
    surchargeNanoUsd: 0n,
    billedCostNanoUsd: 24_100_000n,
    markupMultiplier: 4,
    currency: 'USD',
    priceMissing: false,
    status: 'posted',
    idempotencyKey: 'key-1',
    isSystemCost: false,
    enforced: false,
    occurredAt: new Date('2026-06-01T00:00:00.000Z'),
    ...over
  }
}

describe('computePayloadHash', () => {
  /** Identical metered content yields an identical, 64-char hex digest. */
  it('is stable for identical content', () => {
    const hash = computePayloadHash(makeRecord())
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(computePayloadHash(makeRecord())).toBe(hash)
  })

  /** The idempotency key itself is excluded, so it never changes the hash. */
  it('ignores the idempotency key', () => {
    expect(computePayloadHash(makeRecord({ idempotencyKey: 'key-A' }))).toBe(
      computePayloadHash(makeRecord({ idempotencyKey: 'key-B' }))
    )
  })

  /** Lifecycle/annotation fields are excluded, so settlement never re-hashes. */
  it('ignores status and the reversal annotation', () => {
    const base = computePayloadHash(makeRecord())
    expect(computePayloadHash(makeRecord({ status: 'pending' }))).toBe(base)
    expect(computePayloadHash(makeRecord({ reversedByRecordId: 'rec-9' }))).toBe(base)
  })

  /** A different token count changes the hash. */
  it('changes when a token count differs', () => {
    expect(computePayloadHash(makeRecord({ inputTokens: 1001 }))).not.toBe(
      computePayloadHash(makeRecord())
    )
  })

  /** A different bigint cost changes the hash (bigint fields participate). */
  it('changes when a cost differs', () => {
    expect(computePayloadHash(makeRecord({ billedCostNanoUsd: 24_100_001n }))).not.toBe(
      computePayloadHash(makeRecord())
    )
  })

  /** A different occurredAt changes the hash. */
  it('changes when occurredAt differs', () => {
    expect(
      computePayloadHash(makeRecord({ occurredAt: new Date('2026-06-02T00:00:00.000Z') }))
    ).not.toBe(computePayloadHash(makeRecord()))
  })

  /**
   * The digest is a stored compatibility value: a row written by an earlier version is replayed by
   * comparing this digest, so the formula must not drift. These digests were produced by the
   * explicit field list the hash was first written with.
   */
  const EVERY_OPTIONAL_FIELD: Partial<NewUsageRecord> = {
    beneficiary: { type: 'team', id: 't1' },
    requestedBy: 'rb',
    requestedModel: 'rm',
    extraUnits: { web: 2, a: 1 },
    correlationId: 'c1',
    requestId: 'r1',
    systemCostCategory: 'cat',
    reversesRecordId: 'rev1',
    reversedByRecordId: 'ignored'
  }
  it.each<[string, Partial<NewUsageRecord>, string]>([
    ['a plain record', {}, 'd9f4f636643075b5d061bac5635339daa101584dc49021c4e37aa8cdc72f6564'],
    [
      'a record with every optional field',
      EVERY_OPTIONAL_FIELD,
      '87b2364a43f05a368f052a8fd7278ea703bf243df96c742121d304f37592b15e'
    ],
    [
      'a price-missing record',
      { priceMissing: true, priceVersionId: null },
      'c961d7c2d3aca1205e9395f0d383acac790db51548a7c169426fe775d49d0ed0'
    ]
  ])('keeps the stored digest for %s', (_name, over, digest) => {
    const record = makeRecord({
      tags: ['b', 'a'],
      cacheReadTokens: 1,
      cacheWrite5mTokens: 2,
      cacheWrite1hTokens: 3,
      reasoningTokens: 4,
      audioInTokens: 5,
      audioOutTokens: 6,
      imageInTokens: 7,
      imageOutTokens: 8,
      totalTokens: 1536,
      surchargeNanoUsd: 5n,
      enforced: true,
      ...over
    })
    expect(computePayloadHash(record)).toBe(digest)
  })
})
