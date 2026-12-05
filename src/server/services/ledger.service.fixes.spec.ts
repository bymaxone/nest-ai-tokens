/**
 * @fileoverview The ledger service's correlation-id filter and the refusal of `transition()` to annotate a compensating
 * record as reversed, and the single store call a settlement and a release make.
 * @layer server
 */

import type { AiTokensErrorResponse } from '../../shared'
import { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import { AiTokensException } from '../errors'
import { LedgerService, type LedgerAppendInput } from './ledger.service'

/** A ledger input for the tenant, with the fields a test varies. */
function input(over: Partial<LedgerAppendInput> = {}): LedgerAppendInput {
  return {
    tenantId: 't1',
    scope: { type: 'user', id: 'u1' },
    provider: 'openai',
    model: 'gpt-5',
    operation: 'chat',
    serviceTier: 'standard',
    feature: 'chat.reply',
    tags: [],
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    reasoningTokens: 0,
    audioInTokens: 0,
    audioOutTokens: 0,
    imageInTokens: 0,
    imageOutTokens: 0,
    priceVersionId: 'price-1',
    rawCostNanoUsd: 100n,
    surchargeNanoUsd: 0n,
    billedCostNanoUsd: 100n,
    markupMultiplier: 1,
    currency: 'USD',
    priceMissing: false,
    status: 'posted',
    isSystemCost: false,
    enforced: false,
    occurredAt: new Date('2026-06-01T00:00:00.000Z'),
    ...over
  }
}

/** The error code and reason of a refusal. */
async function refusal(promise: Promise<unknown>): Promise<{ code: string; reason: unknown }> {
  const error = await promise.catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(AiTokensException)
  const body = (error as AiTokensException).getResponse() as AiTokensErrorResponse
  return {
    code: body.error.code,
    reason: (body.error.details as { reason?: unknown } | undefined)?.reason
  }
}

describe('LedgerService correlationId filter', () => {
  /** Seed two correlated rows, one other and one uncorrelated. */
  async function seed(): Promise<LedgerService> {
    const service = new LedgerService(new InMemoryLedgerStore())
    await service.append(input({ correlationId: 'req-1', billedCostNanoUsd: 7n }), 'k1')
    await service.append(input({ correlationId: 'req-1', billedCostNanoUsd: 3n }), 'k2')
    await service.append(input({ correlationId: 'req-2' }), 'k3')
    await service.append(input(), 'k4')
    return service
  }

  /** query() returns only the rows that carry the id. */
  it('narrows query() to the rows of the correlation id', async () => {
    const service = await seed()
    const rows = await service.query({ tenantId: 't1', correlationId: 'req-1' })
    expect(rows.map((row) => row.idempotencyKey).sort()).toEqual(['k1', 'k2'])
  })

  /** sumCost() totals only the rows that carry the id. */
  it('narrows sumCost() to the rows of the correlation id', async () => {
    const service = await seed()
    const sum = await service.sumCost({ tenantId: 't1', correlationId: 'req-1' })
    expect(sum.records).toBe(2)
    expect(sum.billedCostNanoUsd).toBe(10n)
  })

  /** An id nobody carries selects nothing, and no id selects everything. */
  it('selects nothing for an unknown id and everything without one', async () => {
    const service = await seed()
    expect(await service.query({ tenantId: 't1', correlationId: 'nope' })).toEqual([])
    expect(await service.query({ tenantId: 't1' })).toHaveLength(4)
  })

  /** An id of 256 characters is accepted; 257, a NUL or a non-string is refused with the argument named. */
  it('refuses an id that is too long, holds a NUL or is not text', async () => {
    const service = await seed()
    expect(await service.query({ tenantId: 't1', correlationId: 'x'.repeat(256) })).toEqual([])
    expect(
      (await refusal(service.query({ tenantId: 't1', correlationId: 'x'.repeat(257) }))).reason
    ).toBe('correlationId must be at most 256 characters')
    expect(
      (await refusal(service.sumCost({ tenantId: 't1', correlationId: 'a\u0000b' }))).reason
    ).toBe('correlationId must not contain a NUL character')
    const bad = { tenantId: 't1', correlationId: 5 } as unknown as { tenantId: string }
    expect((await refusal(service.query(bad))).reason).toBe('correlationId must be a string')
  })
})

describe('LedgerService.transition to reversed', () => {
  /** Count the calls a store receives, by method. */
  function counting(store: InMemoryLedgerStore): Record<string, number> {
    const counts: Record<string, number> = {}
    for (const name of ['findById', 'transition', 'findByIdempotencyKey', 'append'] as const) {
      const original = store[name].bind(store) as (...args: unknown[]) => unknown
      ;(store as unknown as Record<string, unknown>)[name] = (...args: unknown[]): unknown => {
        counts[name] = (counts[name] ?? 0) + 1
        return original(...args)
      }
    }
    return counts
  }

  /** A compensating record cannot be annotated as reversed, and stays posted. */
  it('refuses a compensating record', async () => {
    const service = new LedgerService(new InMemoryLedgerStore())
    const original = await service.append(input(), 'k1')
    const compensating = await service.reverse(original.id, 'refund')
    const refused = await refusal(
      service.transition(compensating.id, 'posted', 'reversed', { reversedByRecordId: 'x' })
    )
    expect(refused).toEqual({
      code: 'AI_TOKENS_IDEMPOTENCY_CONFLICT',
      reason: 'cannot reverse a compensating record'
    })
    expect((await service.findById(compensating.id))?.status).toBe('posted')
  })

  /** An ordinary posted record is still annotated, and a missing one still answers null. */
  it('annotates an ordinary posted record and answers null for a missing one', async () => {
    const service = new LedgerService(new InMemoryLedgerStore())
    const row = await service.append(input(), 'k1')
    expect(
      (await service.transition(row.id, 'posted', 'reversed', { reversedByRecordId: 'c1' }))?.status
    ).toBe('reversed')
    expect(
      await service.transition('missing', 'posted', 'reversed', { reversedByRecordId: 'c1' })
    ).toBeNull()
  })

  /** A settlement and a release make the one store call, `transition`, and read no record. */
  it('adds no store read to a settlement or a release', async () => {
    const store = new InMemoryLedgerStore()
    const service = new LedgerService(store)
    const hold = await service.append(input({ status: 'pending' }), 'k1')
    const other = await service.append(input({ status: 'pending' }), 'k2')
    const counts = counting(store)
    await service.transition(hold.id, 'pending', 'posted', { billedCostNanoUsd: 5n })
    await service.transition(other.id, 'pending', 'released', undefined, {})
    expect(counts).toEqual({ transition: 2 })
  })

  /** A reversal reads the original, then the annotation reads it once more to check it is not compensating. */
  it('reads the original twice in reverse(): once to negate it, once to annotate it', async () => {
    const store = new InMemoryLedgerStore()
    const service = new LedgerService(store)
    const row = await service.append(input(), 'k1')
    const counts = counting(store)
    await service.reverse(row.id, 'refund')
    expect(counts.findById).toBe(2)
  })
})
