/**
 * @fileoverview The usage record read of the admin service: what the view holds and leaves out, how a record of another tenant is kept
 * out, what a store without the method gets, that a read never writes, and how a failure of the store reaches a caller.
 * @layer test
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { IAiTokensStore, UsageRecord } from '@bymax-one/nest-ai-tokens'
import { makeFullStore } from '../../test/fakes/full-store'
import { resolveAdminOptions } from './admin-options'
import type { AdminReadContext } from './admin-reads-common'
import { getUsageRecord } from './admin-usage-reads'

/** The names of the ledger methods that write. */
const WRITES = ['append', 'transition'] as const

/** The fake store plus the number of write calls it received. */
interface Fake {
  readonly store: IAiTokensStore
  readonly methods: Record<string, jest.Mock>
  writes: () => number
}

/** One ledger record, with everything a view reads. */
function record(over: Partial<UsageRecord> = {}): UsageRecord {
  return {
    id: 'r1',
    tenantId: 't1',
    scope: { type: 'user', id: 'u1' },
    provider: 'openai',
    model: 'gpt-x',
    operation: 'chat',
    serviceTier: 'standard',
    feature: 'chat',
    tags: ['a'],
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
    totalTokens: 55,
    priceVersionId: 'p1',
    rawCostNanoUsd: 100n,
    surchargeNanoUsd: 20n,
    billedCostNanoUsd: 120n,
    markupMultiplier: 1.2,
    currency: 'USD',
    priceMissing: false,
    status: 'posted',
    idempotencyKey: 'secret-key',
    requestId: 'req-1',
    isSystemCost: false,
    enforced: true,
    prevHash: 'prev',
    hash: 'hash',
    occurredAt: new Date('2026-02-01T00:00:00.000Z'),
    createdAt: new Date('2026-02-01T00:00:01.000Z'),
    updatedAt: new Date('2026-02-01T00:00:02.000Z'),
    ...over
  }
}

/** A store with the record read, which counts every write; `without` leaves methods out, `over` replaces them. */
function fake(without: readonly string[] = [], over: Record<string, jest.Mock> = {}): Fake {
  const methods: Record<string, jest.Mock> = {
    findByIdForTenant: jest.fn(() => Promise.resolve(record())),
    ...over
  }
  const kept = Object.fromEntries(
    Object.entries(methods).filter(([name]) => !without.includes(name))
  )
  const writes: Record<string, jest.Mock> = {}
  for (const name of WRITES) writes[name] = jest.fn(() => Promise.reject(new Error('a read wrote')))
  return {
    store: { ...makeFullStore(), ...writes, ...kept },
    methods: kept,
    writes: () => WRITES.reduce((sum, name) => sum + (writes[name]?.mock.calls.length ?? 0), 0)
  }
}

/** The context of a read over `store`. */
function context(store: IAiTokensStore): AdminReadContext {
  return {
    store,
    wallets: { enabled: false },
    bounds: resolveAdminOptions({ defaultPageSize: 2, maxPageSize: 5, timeoutMs: 10_000 }, 500)
  }
}

/** The code and details of the refusal a promise rejects with. */
async function refusal(promise: Promise<unknown>): Promise<{ code: string; details: unknown }> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(AiTokensException)
    const body = (error as AiTokensException).getResponse() as {
      error: { code: string; details: unknown }
    }
    return body.error
  }
  throw new Error('expected a refusal')
}

describe('getUsageRecord', () => {
  /** The view holds the record's facts and none of its key, request id or hash chain. */
  it('returns the view of a record without its key, request id or hashes', async () => {
    const f = fake()
    const view = await getUsageRecord(context(f.store), { tenantId: 't1', recordId: 'r1' })
    expect(view).toMatchObject({
      id: 'r1',
      tenantId: 't1',
      occurredAt: '2026-02-01T00:00:00.000Z',
      createdAt: '2026-02-01T00:00:01.000Z',
      scope: { type: 'user', id: 'u1' },
      beneficiary: null,
      requestedModel: null,
      tags: ['a'],
      tokens: { input: 1, output: 2, cacheRead: 3, total: 55, imageOut: 10 },
      extraUnits: null,
      rawCostNanoUsd: '100',
      surchargeNanoUsd: '20',
      billedCostNanoUsd: '120',
      reversedByRecordId: null,
      reversesRecordId: null,
      systemCostCategory: null
    })
    expect(view).not.toHaveProperty('correlationId')
    const text = JSON.stringify(view)
    for (const hidden of ['secret-key', 'req-1', 'prev', 'hash', 'walletId']) {
      expect(text).not.toContain(hidden)
    }
    expect(f.methods.findByIdForTenant).toHaveBeenCalledWith('t1', 'r1')
  })

  /** Every optional field of a record shows when the record has it. */
  it('shows the optional fields a record has', async () => {
    const f = fake([], {
      findByIdForTenant: jest.fn(() =>
        Promise.resolve(
          record({
            beneficiary: { type: 'team', id: 'b1' },
            requestedModel: 'gpt-y',
            extraUnits: { searches: 3 },
            reversedByRecordId: 'r2',
            reversesRecordId: 'r0',
            correlationId: 'c1',
            systemCostCategory: 'sys'
          })
        )
      )
    })
    const view = await getUsageRecord(context(f.store), { tenantId: 't1', recordId: 'r1' })
    expect(view).toMatchObject({
      beneficiary: { type: 'team', id: 'b1' },
      requestedModel: 'gpt-y',
      extraUnits: { searches: 3 },
      reversedByRecordId: 'r2',
      reversesRecordId: 'r0',
      systemCostCategory: 'sys'
    })
    expect(JSON.stringify(view)).not.toContain('c1')
    expect(view).not.toHaveProperty('correlationId')
  })

  /** No such record in the tenant is `null`, which is what another tenant's id also gets from a store that keys by tenant. */
  it('answers null when the tenant has no such record', async () => {
    const f = fake([], { findByIdForTenant: jest.fn(() => Promise.resolve(null)) })
    expect(await getUsageRecord(context(f.store), { tenantId: 't1', recordId: 'other' })).toBeNull()
  })

  /** A store that returns another tenant's record is refused, and the record is not shown. */
  it('refuses a record of another tenant that a store returned', async () => {
    const f = fake([], {
      findByIdForTenant: jest.fn(() => Promise.resolve(record({ tenantId: 't2' })))
    })
    const error = await refusal(
      getUsageRecord(context(f.store), { tenantId: 't1', recordId: 'r1' })
    )
    expect(error).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'foreign' }
    })
    expect(JSON.stringify(error)).not.toContain('t2')
  })

  /** A store without the method is not supported, and the id is never looked up without its tenant. */
  it('is not supported without findByIdForTenant and never uses the id alone', async () => {
    const f = fake(['findByIdForTenant'])
    const findById = jest.fn(() => Promise.resolve(record()))
    const store: IAiTokensStore = { ...f.store, findById }
    expect(
      await refusal(getUsageRecord(context(store), { tenantId: 't1', recordId: 'r1' }))
    ).toMatchObject({
      code: 'AI_TOKENS_NOT_SUPPORTED',
      details: { method: 'findByIdForTenant' }
    })
    expect(findById).not.toHaveBeenCalled()
  })

  /** A record that the view cannot map is a failed store, with no detail of the record. */
  it('answers a record that cannot be mapped as an unavailable store', async () => {
    const f = fake([], {
      findByIdForTenant: jest.fn(() => Promise.resolve({ ...record(), createdAt: undefined }))
    })
    expect(
      await refusal(getUsageRecord(context(f.store), { tenantId: 't1', recordId: 'r1' }))
    ).toMatchObject({ code: 'AI_TOKENS_STORE_UNAVAILABLE', details: { reason: 'failed' } })
  })

  /** A bad tenant or record id is refused before the store is asked. */
  it.each([
    ['a missing record id', { tenantId: 't1' }, 'recordId'],
    ['a record id with a line separator', { tenantId: 't1', recordId: 'a b' }, 'recordId'],
    ['a missing tenant', { recordId: 'r1' }, 'tenantId']
  ])('refuses %s', async (_name, given, argument) => {
    const f = fake()
    expect(await refusal(getUsageRecord(context(f.store), given))).toMatchObject({
      code: 'AI_TOKENS_INVALID_QUERY',
      details: { argument }
    })
    expect(f.methods.findByIdForTenant).not.toHaveBeenCalled()
  })

  /** A store that fails shows no detail of its failure, and a read never writes. */
  it('answers a failing store as unavailable and writes nothing', async () => {
    const f = fake([], {
      findByIdForTenant: jest.fn(() => Promise.reject(new Error('password=hunter2')))
    })
    const error = await refusal(
      getUsageRecord(context(f.store), { tenantId: 't1', recordId: 'r1' })
    )
    expect(error).toMatchObject({
      code: 'AI_TOKENS_STORE_UNAVAILABLE',
      details: { reason: 'failed' }
    })
    expect(JSON.stringify(error)).not.toContain('hunter2')
    expect(f.writes()).toBe(0)
  })
})
