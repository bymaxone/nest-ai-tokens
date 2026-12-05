/**
 * @fileoverview The hash chain of the ledger: how a record is chained to its predecessor, how verification reads a chain and
 * reports its forks, and how the siblings of one predecessor are grouped, ordered and bounded.
 * @layer server
 */

import { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import type { UsageRecord } from '../../shared'
import {
  chainHash,
  forksOf as groupForks,
  verifyChainRecords,
  type ChainFork
} from '../utils/hash-chain'
import { LedgerService, type LedgerAppendInput, type LedgerAuditHook } from './ledger.service'
import { defined } from '../../../test/fakes/defined'

/** Build a `LedgerAppendInput`; `over` replaces any field under test. */
function makeInput(over: Partial<LedgerAppendInput> = {}): LedgerAppendInput {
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
    priceVersionId: 'price-1',
    rawCostNanoUsd: 6_025_000n,
    surchargeNanoUsd: 0n,
    billedCostNanoUsd: 24_100_000n,
    markupMultiplier: 4,
    currency: 'USD',
    priceMissing: false,
    status: 'posted',
    isSystemCost: false,
    enforced: false,
    occurredAt: new Date('2026-06-01T00:00:00.000Z'),
    ...over
  }
}

/** Construct a ledger service with the chain flag set and an optional audit hook. */
function makeService(
  store: InMemoryLedgerStore,
  hashChain: boolean,
  audit?: LedgerAuditHook
): LedgerService {
  return new LedgerService(store, { ledger: { hashChain } }, audit)
}

/** The least CPU time, in microseconds, that one of `runs` runs of `fn` used: the run that met the fewest interruptions. */
function leastCpuOf(runs: number, fn: () => void): number {
  let least = Number.POSITIVE_INFINITY
  for (let run = 0; run < runs; run++) {
    const before = process.cpuUsage()
    fn()
    const used = process.cpuUsage(before)
    least = Math.min(least, used.user + used.system)
  }
  return least
}

describe('LedgerService hash chain', () => {
  /** Disabled by default: no chain lookup, no hashes written. */
  it('computes nothing when the chain is disabled', async () => {
    const store = new InMemoryLedgerStore()
    const service = new LedgerService(store)
    const a = await service.append(makeInput(), 'a')
    const b = await service.append(makeInput({ inputTokens: 5 }), 'b')
    expect(store.lastHashCalls).toBe(0)
    expect(a.hash).toBeUndefined()
    expect(b.hash).toBeUndefined()
  })

  /** Enabled: record → settle → reverse produces a verifiable chain, audited. */
  it('verifies a chain spanning record, settle, and reverse', async () => {
    const store = new InMemoryLedgerStore()
    const audit = jest.fn()
    const service = makeService(store, true, audit)

    const original = await service.append(makeInput(), 'a')
    expect(original.hash).toBeDefined()

    const hold = await service.append(makeInput({ status: 'pending' }), 'h')
    await service.transition(hold.id, 'pending', 'posted', { billedCostNanoUsd: 5n })

    await service.reverse(original.id, 'refund')

    const result = await service.verifyChain('tenant-1')
    expect(result).toMatchObject({
      valid: true,
      unchainedCount: 0,
      chainStartsAtRecordId: original.id
    })
    expect(audit).toHaveBeenCalledWith('ai_tokens.chain.verified', {
      tenantId: 'tenant-1',
      valid: true,
      unchainedCount: 0
    })
  })

  /** Tampering any posted row makes verifyChain report exactly that row. */
  it('detects a tampered posted row', async () => {
    const store = new InMemoryLedgerStore()
    const audit = jest.fn()
    const service = makeService(store, true, audit)

    await service.append(makeInput(), 'a')
    const b = await service.append(makeInput({ inputTokens: 5 }), 'b')
    await service.append(makeInput({ inputTokens: 9 }), 'c')

    // The service hands out copies, so the stored row is tampered with where it is kept.
    const stored = await store.findById(b.id)
    defined(stored).billedCostNanoUsd = 999_999_999n

    const result = await service.verifyChain('tenant-1')
    expect(result).toEqual({ valid: false, brokenAtRecordId: b.id, unchainedCount: 0 })
    expect(audit).toHaveBeenCalledWith('ai_tokens.chain.verified', {
      tenantId: 'tenant-1',
      valid: false,
      unchainedCount: 0,
      brokenAtRecordId: b.id
    })
  })

  /** A pending hold is excluded from the chain; settling it keeps the chain valid. */
  it('excludes pending holds and stays valid after settlement', async () => {
    const store = new InMemoryLedgerStore()
    const service = makeService(store, true)

    await service.append(makeInput(), 'a')
    const hold = await service.append(makeInput({ status: 'pending' }), 'h')
    expect(hold.hash).toBeUndefined()
    expect((await service.verifyChain('tenant-1')).valid).toBe(true)

    await service.transition(hold.id, 'pending', 'posted', { billedCostNanoUsd: 5n })
    expect((await service.verifyChain('tenant-1')).valid).toBe(true)
  })

  /** verifyChain honors the occurredAt range bounds and self-verifies each in-range row. */
  it('honors the from/to range bounds', async () => {
    const store = new InMemoryLedgerStore()
    const service = makeService(store, true)
    await service.append(makeInput({ occurredAt: new Date('2026-06-01T00:00:00.000Z') }), 'a')
    await service.append(makeInput({ occurredAt: new Date('2026-06-10T00:00:00.000Z') }), 'b')
    expect(
      (await service.verifyChain('tenant-1', new Date('2026-06-05T00:00:00.000Z'))).valid
    ).toBe(true)
    expect(
      (await service.verifyChain('tenant-1', undefined, new Date('2026-06-05T00:00:00.000Z'))).valid
    ).toBe(true)
  })
})

/** Remove optional chain fields from a stored record, as an attacker with write access would. */
function strip(record: UsageRecord, ...fields: ('hash' | 'prevHash')[]): void {
  if (fields.includes('hash')) delete record.hash
  if (fields.includes('prevHash')) delete record.prevHash
}

describe('LedgerService hash chain over a mixed ledger', () => {
  /** Rows written before the chain was enabled are counted as unchained; the chain verifies from its genesis. */
  it('reports rows from before enablement as unchained and starts the chain at the first hashed row', async () => {
    const store = new InMemoryLedgerStore()
    const off = makeService(store, false)
    await off.append(makeInput(), 'old1')
    await off.append(makeInput({ inputTokens: 2 }), 'old2')
    const on = makeService(store, true)
    const new1 = await on.append(makeInput({ inputTokens: 3 }), 'new1')
    await on.append(makeInput({ inputTokens: 4 }), 'new2')
    expect(await on.verifyChain('tenant-1')).toEqual({
      valid: true,
      unchainedCount: 2,
      chainStartsAtRecordId: new1.id
    })
  })

  /** A hold created before a record that settled first sits ahead of it in the listing yet links to it: still valid. */
  it('follows the links, not the creation order', async () => {
    const store = new InMemoryLedgerStore()
    const service = makeService(store, true)
    const hold = await service.append(makeInput({ status: 'pending' }), 'hold')
    const quick = await service.append(makeInput({ inputTokens: 7 }), 'quick')
    await service.transition(hold.id, 'pending', 'posted', { billedCostNanoUsd: 5n })
    expect(await service.verifyChain('tenant-1')).toEqual({
      valid: true,
      unchainedCount: 0,
      chainStartsAtRecordId: quick.id
    })
  })

  /** Removing a chained row's hash but keeping its link is the downgrade attempt: broken at that row. */
  it('flags a post-genesis row whose hash was removed', async () => {
    const store = new InMemoryLedgerStore()
    const service = makeService(store, true)
    await service.append(makeInput(), 'a')
    const b = await service.append(makeInput({ inputTokens: 5 }), 'b')
    await service.append(makeInput({ inputTokens: 9 }), 'c')
    strip(defined(await store.findById(b.id)), 'hash')
    expect(await service.verifyChain('tenant-1')).toEqual({
      valid: false,
      brokenAtRecordId: b.id,
      unchainedCount: 1
    })
  })

  /** Removing the hash and the link of a middle row leaves its successor pointing at nothing: broken at the successor. */
  it('flags the successor of a middle row stripped of hash and link', async () => {
    const store = new InMemoryLedgerStore()
    const service = makeService(store, true)
    await service.append(makeInput(), 'a')
    const b = await service.append(makeInput({ inputTokens: 5 }), 'b')
    const c = await service.append(makeInput({ inputTokens: 9 }), 'c')
    strip(defined(await store.findById(b.id)), 'hash', 'prevHash')
    expect(await service.verifyChain('tenant-1')).toEqual({
      valid: false,
      brokenAtRecordId: c.id,
      unchainedCount: 1
    })
  })

  /** Changing a chained row's content after the fact still breaks at that row. */
  it('flags a post-genesis payload change', async () => {
    const store = new InMemoryLedgerStore()
    const service = makeService(store, true)
    await service.append(makeInput(), 'a')
    const b = await service.append(makeInput({ inputTokens: 5 }), 'b')
    defined(await store.findById(b.id)).inputTokens = 6
    expect(await service.verifyChain('tenant-1')).toEqual({
      valid: false,
      brokenAtRecordId: b.id,
      unchainedCount: 0
    })
  })

  /** Settled rows with no hash at all mean the chain was never enabled, which is not tampering. */
  it('reports a ledger with no hashed row as never enabled', async () => {
    const store = new InMemoryLedgerStore()
    const audit = jest.fn()
    const service = makeService(store, false, audit)
    await service.append(makeInput(), 'a')
    await service.append(makeInput({ inputTokens: 2 }), 'b')
    expect(await service.verifyChain('tenant-1')).toEqual({
      valid: false,
      status: 'never-enabled',
      unchainedCount: 2
    })
    expect(audit).toHaveBeenCalledWith('ai_tokens.chain.verified', {
      tenantId: 'tenant-1',
      valid: false,
      unchainedCount: 2,
      status: 'never-enabled'
    })
  })

  /** A tenant with no settled record has nothing to verify and nothing unchained. */
  it('treats a tenant without settled records as valid', async () => {
    const service = makeService(new InMemoryLedgerStore(), true)
    expect(await service.verifyChain('tenant-1')).toEqual({ valid: true, unchainedCount: 0 })
  })

  /** A window that starts mid-chain checks each row's own hash and claims no genesis. */
  it('verifies a window that starts mid-chain without a genesis', async () => {
    const store = new InMemoryLedgerStore()
    const service = makeService(store, true)
    await service.append(makeInput({ occurredAt: new Date('2026-06-01T00:00:00.000Z') }), 'a')
    await service.append(
      makeInput({ inputTokens: 5, occurredAt: new Date('2026-06-10T00:00:00.000Z') }),
      'b'
    )
    await service.append(
      makeInput({ inputTokens: 9, occurredAt: new Date('2026-06-20T00:00:00.000Z') }),
      'c'
    )
    expect(await service.verifyChain('tenant-1', new Date('2026-06-05T00:00:00.000Z'))).toEqual({
      valid: true,
      unchainedCount: 0
    })
  })

  /** An upper bound can cut the chain too when occurredAt is out of order: the structural rules are skipped there as well. */
  it('skips the structural rules for a call bounded only by an upper date', async () => {
    const store = new InMemoryLedgerStore()
    const service = makeService(store, true)
    await service.append(makeInput({ occurredAt: new Date('2026-06-20T00:00:00.000Z') }), 'a')
    await service.append(
      makeInput({ inputTokens: 5, occurredAt: new Date('2026-06-01T00:00:00.000Z') }),
      'b'
    )
    await service.append(
      makeInput({ inputTokens: 9, occurredAt: new Date('2026-06-10T00:00:00.000Z') }),
      'c'
    )
    expect(
      await service.verifyChain('tenant-1', undefined, new Date('2026-06-12T00:00:00.000Z'))
    ).toEqual({ valid: true, unchainedCount: 0 })
    expect((await service.verifyChain('tenant-1')).valid).toBe(true)
  })
})

describe('verifyChainRecords structure', () => {
  /** Build three chained records a -> b -> c through a real service so their hashes are genuine. */
  async function chained(): Promise<[UsageRecord, UsageRecord, UsageRecord]> {
    const service = makeService(new InMemoryLedgerStore(), true)
    const a = await service.append(makeInput(), 'a')
    const b = await service.append(makeInput({ inputTokens: 5 }), 'b')
    const c = await service.append(makeInput({ inputTokens: 9 }), 'c')
    return [a, b, c]
  }

  /** Deleting a record that no other record names as its predecessor goes unnoticed: here the settled hold. Pins the documented limit. */
  it('does not notice a deleted record that no other record links to', async () => {
    const service = makeService(new InMemoryLedgerStore(), true)
    const hold = await service.append(makeInput({ status: 'pending' }), 'hold')
    const quick = await service.append(makeInput({ inputTokens: 7 }), 'quick')
    await service.transition(hold.id, 'pending', 'posted', { billedCostNanoUsd: 5n })
    const next = await service.append(makeInput({ inputTokens: 8 }), 'next')
    const settledHold = (await service.query({ tenantId: 'tenant-1', status: ['posted'] })).find(
      (record) => record.id === hold.id
    )
    expect(settledHold?.prevHash).toBe(quick.hash)
    expect(next.prevHash).toBe(quick.hash)
    // The hold is deleted: no remaining record names it, so the rest still verifies.
    expect(verifyChainRecords([quick, next], true)).toEqual({
      valid: true,
      unchainedCount: 0,
      chainStartsAtRecordId: quick.id
    })
  })

  /**
   * Two records that share a predecessor keep the chain valid and are reported as a fork: a fork alone
   * is not proof of tampering, so the library reports it and leaves the judgement to the operator.
   */
  it('accepts two records that share a predecessor and reports them as a fork', async () => {
    const [a, first] = await chained()
    const b = { ...first, createdAt: new Date('2026-06-01T00:00:00.000Z') }
    const sibling = {
      ...b,
      id: 'sibling',
      createdAt: new Date('2026-06-02T00:00:00.000Z'),
      hash: chainHash(a.hash ?? null, { ...b, id: 'sibling' })
    }
    expect(verifyChainRecords([a, b, sibling], true)).toEqual({
      valid: true,
      unchainedCount: 0,
      chainStartsAtRecordId: a.id,
      forks: [
        {
          parentHash: a.hash,
          records: [
            { id: b.id, createdAt: b.createdAt },
            { id: 'sibling', createdAt: sibling.createdAt }
          ]
        }
      ]
    })
  })

  /** A chain without a shared predecessor carries no `forks` key at all, so existing equality checks keep holding. */
  it('omits forks when no two records share a predecessor', async () => {
    const [a, b, c] = await chained()
    expect('forks' in verifyChainRecords([a, b, c], true)).toBe(false)
  })

  /** A record whose predecessor is `parent`, with a chosen id and creation time, hashed correctly. */
  function childOf(
    parent: UsageRecord,
    template: UsageRecord,
    id: string,
    createdAt: Date
  ): UsageRecord {
    return {
      ...template,
      id,
      createdAt,
      prevHash: parent.hash ?? '',
      hash: chainHash(parent.hash ?? null, { ...template, id })
    }
  }

  /** The forks of a verified chain; fails the test when the chain is not valid. */
  function forksOf(records: UsageRecord[], structural: boolean): ChainFork[] | undefined {
    const result = verifyChainRecords(records, structural)
    if (!result.valid || 'status' in result) throw new Error('expected a valid chain')
    return result.forks
  }

  /** Siblings are listed oldest first, ties broken by id, whatever the listing order was. */
  it('orders the siblings of a fork by createdAt then id', async () => {
    const [a, b] = await chained()
    const t = (day: number): Date => new Date(Date.UTC(2026, 4, day))
    const late = childOf(a, b, 'late', t(9))
    const tieB = childOf(a, b, 'tie-b', t(5))
    const tieA = childOf(a, b, 'tie-a', t(5))
    const early = childOf(a, b, 'zz-early', t(1))
    expect(forksOf([a, late, tieB, early, tieA], true)).toEqual([
      {
        parentHash: a.hash,
        records: [
          { id: 'zz-early', createdAt: t(1) },
          { id: 'tie-a', createdAt: t(5) },
          { id: 'tie-b', createdAt: t(5) },
          { id: 'late', createdAt: t(9) }
        ]
      }
    ])
  })

  /** Each shared predecessor is its own fork. */
  it('reports each shared predecessor as its own fork', async () => {
    const [a, first] = await chained()
    const b = { ...first, createdAt: new Date('2026-06-01T00:00:00.000Z') }
    const at = new Date('2026-06-03T00:00:00.000Z')
    const forks = forksOf(
      [a, b, childOf(a, b, 'x1', at), childOf(b, b, 'y1', at), childOf(b, b, 'y2', at)],
      true
    )
    expect(
      forks?.map((fork) => [fork.parentHash, fork.records.map((record) => record.id)])
    ).toEqual([
      [a.hash, [b.id, 'x1']],
      [b.hash, ['y1', 'y2']]
    ])
  })

  /**
   * Grouping the siblings of one parent is linear in the records: a tenant with many records on one
   * predecessor must not stall the event loop. The test compares one grouping of eight times as many records
   * with eight groupings of the smaller set, each at its least CPU time of several runs, so the cost per record
   * is compared and neither the machine's speed nor its load decides: a busy machine delays a run on the clock
   * but not the CPU time it uses. Work that grows with the records costs about the same per record, which
   * measured 1.1 to 2.0 on a loaded machine, and a copy of the group per record costs far more per record at
   * this size, which measured 17 or more. The bound sits between the two.
   */
  it('groups a large fork in linear time', async () => {
    const [a, first] = await chained()
    // Scattered creation times, so that ordering the siblings is real work and each run takes milliseconds.
    const fork = (count: number): UsageRecord[] => [
      a,
      ...Array.from({ length: count + 1 }, (_, i) => ({
        ...first,
        id: `sibling-${String(i).padStart(6, '0')}`,
        prevHash: a.hash ?? '',
        createdAt: new Date(((i * 7919) % 99_991) * 1000)
      }))
    ]
    const small = fork(10_000)
    const large = fork(80_000)
    expect(groupForks(large)[0]?.records).toHaveLength(80_001)
    const eightSmall = leastCpuOf(5, () => {
      for (let round = 0; round < 8; round++) groupForks(small)
    })
    const oneLarge = leastCpuOf(5, () => groupForks(large))
    expect(oneLarge / eightSmall).toBeLessThan(6)
  }, 120_000)

  /** Many distinct parents with two children each yield one fork per parent, every fork holding exactly its own two siblings. */
  it('groups many distinct parents into one fork each', async () => {
    const [, first] = await chained()
    const parents = 5_000
    const records: UsageRecord[] = Array.from({ length: parents * 2 }, (_, i) => ({
      ...first,
      id: `r-${String(i).padStart(6, '0')}`,
      prevHash: `parent-${String(i % parents).padStart(5, '0')}`,
      createdAt: new Date(i * 1000)
    }))
    const forks = groupForks(records)
    expect(forks).toHaveLength(parents)
    expect(forks.every((fork) => fork.records.length === 2)).toBe(true)
    expect(forks.map((fork) => fork.parentHash)).toEqual(
      [...forks.map((fork) => fork.parentHash)].sort()
    )
    expect(forks[7]?.records.map((record) => record.id)).toEqual(['r-000007', 'r-005007'])
  })

  /** A bounded call reports the siblings inside its window, and a parent outside the window is still named. */
  it('reports a fork on a bounded call from the siblings in the window', async () => {
    const [a, first] = await chained()
    const b = { ...first, createdAt: new Date('2026-06-01T00:00:00.000Z') }
    const sibling = childOf(a, b, 'sibling', new Date('2026-06-03T00:00:00.000Z'))
    expect(forksOf([b, sibling], false)).toEqual([
      {
        parentHash: a.hash,
        records: [
          { id: b.id, createdAt: b.createdAt },
          { id: 'sibling', createdAt: sibling.createdAt }
        ]
      }
    ])
  })

  /** Two records at the genesis position share the null predecessor: a bounded call reports them, an unbounded one flags the second start. */
  it('reports siblings at the genesis position on a bounded call', async () => {
    const [genesis] = await chained()
    const a = { ...genesis, createdAt: new Date('2026-06-01T00:00:00.000Z') }
    const other = {
      ...a,
      id: 'other-genesis',
      createdAt: new Date('2026-06-03T00:00:00.000Z'),
      hash: chainHash(null, { ...a, id: 'other-genesis' })
    }
    expect(
      forksOf([a, other], false)?.map((fork) => [
        fork.parentHash,
        fork.records.map((record) => record.id)
      ])
    ).toEqual([[null, [a.id, 'other-genesis']]])
    expect(verifyChainRecords([a, other], true)).toEqual({
      valid: false,
      brokenAtRecordId: 'other-genesis',
      unchainedCount: 0
    })
  })

  /** The audit hook carries the number of forks, and only when there is one, so existing payloads are unchanged. */
  it('audits the fork count when the chain forks', async () => {
    const [a, b] = await chained()
    const sibling = {
      ...b,
      id: 'sibling',
      hash: chainHash(a.hash ?? null, { ...b, id: 'sibling' })
    }
    const audit = jest.fn()
    const store = new InMemoryLedgerStore()
    jest.spyOn(store, 'query').mockResolvedValue([a, b, sibling])

    const result = await makeService(store, true, audit).verifyChain('tenant-1')

    expect(result.valid && result.forks?.length).toBe(1)
    expect(audit).toHaveBeenCalledWith('ai_tokens.chain.verified', {
      tenantId: 'tenant-1',
      valid: true,
      unchainedCount: 0,
      forkCount: 1
    })
  })

  /** Without its first rows the earliest hashed row has no genesis: its predecessor is missing. */
  it('flags a chain whose first rows are missing', async () => {
    const [, b, c] = await chained()
    expect(verifyChainRecords([b, c], true)).toEqual({
      valid: false,
      brokenAtRecordId: b.id,
      unchainedCount: 0
    })
  })

  /** A second row with no predecessor is a second chain start: broken at it. */
  it('flags a second chain start', async () => {
    const [a, b] = await chained()
    const other = { ...b, id: 'other', hash: chainHash(null, { ...b, id: 'other' }) }
    delete other.prevHash
    expect(verifyChainRecords([a, other], true)).toEqual({
      valid: false,
      brokenAtRecordId: 'other',
      unchainedCount: 0
    })
  })

  /** A gap inside a bounded call is not flagged: the window may have cut the chain, only each row's hash counts. */
  it('skips the structural rules for a bounded call', async () => {
    const [a, , c] = await chained()
    expect(verifyChainRecords([a, c], true)).toEqual({
      valid: false,
      brokenAtRecordId: c.id,
      unchainedCount: 0
    })
    expect(verifyChainRecords([a, c], false)).toEqual({
      valid: true,
      unchainedCount: 0,
      chainStartsAtRecordId: a.id
    })
  })
})
