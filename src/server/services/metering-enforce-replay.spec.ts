/**
 * A retry of a `record({ enforce: true })` call whose enforcement was refused is refused again, and a call that was
 * enforced is replayed without a second debit or consume: the refusals, the replays and the debits kept or given back
 * when the ledger append fails. The ledger row of an enforced record exists only when the wallet and the budget accepted it,
 * so a stored row is the proof that the call was enforced.
 * @layer test
 */
import {
  build,
  balance,
  context,
  grant,
  normalized,
  outcome,
  seedGpt5,
  upsertBudget
} from '../../../test/fakes/metering-enforce-replay-fixtures'
import { defined } from '../../../test/fakes/defined'

describe('record({ enforce: true }) retries', () => {
  it('refuses a retry of a call the wallet refused, and keeps no row for it', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 1n)
    const input = {
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-1' })
    }

    expect(await outcome(built.service.record(input))).toBe('AI_TOKENS_INSUFFICIENT_CREDITS')
    expect(await outcome(built.service.record(input))).toBe('AI_TOKENS_INSUFFICIENT_CREDITS')

    expect(await balance(built)).toBe(1n)
    expect(await built.ledgerStore.findByIdempotencyKey('tenant-1', 'k-1')).toBeNull()
  })

  it('accepts the retry once the wallet is funded, and debits once however often it is replayed', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 1n)
    const input = {
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-2' })
    }
    expect(await outcome(built.service.record(input))).toBe('AI_TOKENS_INSUFFICIENT_CREDITS')

    await grant(built, 10_000_000_000n, 'u1')
    const first = await built.service.record(input)
    const replay = await built.service.record(input)
    const again = await built.service.record(input)

    expect([replay.id, again.id]).toEqual([first.id, first.id])
    expect(first.enforced).toBe(true)
    expect(await balance(built)).toBe(1n + 10_000_000_000n - first.billedCostNanoUsd)
  })

  it('refuses a retry of a call the budget refused, and keeps no row for it', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitNanoUsd: 1n })
    const input = {
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-3' })
    }

    expect(await outcome(built.service.record(input))).toBe('AI_TOKENS_BUDGET_EXCEEDED')
    expect(await outcome(built.service.record(input))).toBe('AI_TOKENS_BUDGET_EXCEEDED')
    expect(await built.ledgerStore.findByIdempotencyKey('tenant-1', 'k-3')).toBeNull()
  })

  it('consumes the budget once when an accepted call is retried', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const input = {
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-4' })
    }

    const first = await built.service.record(input)
    await built.service.record(input)
    await built.service.record(input)

    const [status] = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(defined(status).spent.nanoUsd).toBe(first.billedCostNanoUsd)
  })

  it('charges the wallet once when a keyed call whose ledger append failed is retried', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))
    const input = {
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-5' })
    }

    await expect(built.service.record(input)).rejects.toThrow('connection reset')
    const [released] = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(defined(released).spent.nanoUsd).toBe(0n)

    const retried = await built.service.record(input)

    expect(await balance(built)).toBe(10_000_000_000n - retried.billedCostNanoUsd)
    const [status] = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(defined(status).spent.nanoUsd).toBe(retried.billedCostNanoUsd)
  })

  it('refunds the wallet and releases the budget when a call without a key fails to append', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))

    await expect(
      built.service.record({ usage: normalized(), context: context({ enforce: true }) })
    ).rejects.toThrow('connection reset')

    expect(await balance(built)).toBe(10_000_000_000n)
    const [status] = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(defined(status).spent.nanoUsd).toBe(0n)
  })

  it('keeps the charge of a call whose ledger append committed before the error reached the caller, and replays it on retry', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const append = built.ledgerStore.append.bind(built.ledgerStore)
    jest.spyOn(built.ledgerStore, 'append').mockImplementationOnce(async (...args) => {
      await append(...args)
      throw new Error('timed out after commit')
    })
    const input = {
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-9' })
    }

    await expect(built.service.record(input)).rejects.toThrow('timed out after commit')
    const retried = await built.service.record(input)

    expect(retried.enforced).toBe(true)
    expect(await balance(built)).toBe(10_000_000_000n - retried.billedCostNanoUsd)
    const [status] = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(defined(status).spent.nanoUsd).toBe(retried.billedCostNanoUsd)
  })

  /*
   * Invariant: the consumption recorded under a call's key belongs to the stored row, with or without a wallet bound. A
   * call whose append committed before the error keeps it, and a loser that meets the winner's row does not give
   * the winner's consumption back.
   */
  it('keeps the budget consumption of a committed call when no wallet is bound', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const append = built.ledgerStore.append.bind(built.ledgerStore)
    jest.spyOn(built.ledgerStore, 'append').mockImplementationOnce(async (...args) => {
      await append(...args)
      throw new Error('timed out after commit')
    })
    const input = {
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-b1' })
    }

    await expect(built.service.record(input)).rejects.toThrow('timed out after commit')
    const retried = await built.service.record(input)

    const [status] = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(defined(status).spent.nanoUsd).toBe(retried.billedCostNanoUsd)
    expect(defined(status).spent.count).toBe(1)
  })

  /** A row of the same payer that carries another instant is not this attempt's own: a call without a key gives its own wallet debit back. */
  it('refunds a call without a key when the row found after the error carries another instant', async () => {
    const clock = (): Date => new Date('2026-06-15T00:00:00.000Z')
    const built = build({ wallets: true, budgets: true, clock })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const other = await built.service.record({
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-other' })
    })
    const stored = await built.ledgerStore.findById(other.id)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))
    jest
      .spyOn(built.ledgerStore, 'findByIdempotencyKey')
      .mockResolvedValueOnce({ ...defined(stored), occurredAt: new Date(clock().getTime() + 1) })

    await expect(
      built.service.record({ usage: normalized(), context: context({ enforce: true }) })
    ).rejects.toThrow('connection reset')

    expect(await balance(built)).toBe(10_000_000_000n - other.billedCostNanoUsd)
  })

  /** A row of another payer that carries this attempt's instant is not this attempt's own either. */
  it('refunds a call without a key when the row found after the error belongs to another payer', async () => {
    const clock = (): Date => new Date('2026-06-15T00:00:00.000Z')
    const built = build({ wallets: true, budgets: true, clock })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const other = await built.service.record({
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-other' })
    })
    const stored = await built.ledgerStore.findById(other.id)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))
    jest
      .spyOn(built.ledgerStore, 'findByIdempotencyKey')
      .mockResolvedValueOnce({ ...defined(stored), scope: { type: 'user', id: 'u2' } })

    await expect(
      built.service.record({ usage: normalized(), context: context({ enforce: true }) })
    ).rejects.toThrow('connection reset')

    expect(await balance(built)).toBe(10_000_000_000n - other.billedCostNanoUsd)
  })

  /*
   * Invariant: a loser gives back only the budget movement it applied. Two payers that reuse one key under a tenant-wide
   * budget share the application of that budget, and the loser that only replayed the winner's leaves it alone.
   */
  it('leaves the tenant-wide budget consumption of another payer alone when the loser only replayed it', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, {
      scope: { type: 'tenant', id: 'tenant-1' },
      limitNanoUsd: 1_000_000_000n
    })
    const winner = await built.service.record({
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-shared' })
    })
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))
    await new Promise((resolve) => setTimeout(resolve, 5))

    await expect(
      built.service.record({
        usage: normalized(),
        context: context({
          scope: { type: 'user', id: 'u2' },
          enforce: true,
          idempotencyKey: 'k-shared'
        })
      })
    ).rejects.toThrow('connection reset')

    const statuses = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(statuses.find((status) => status.spent.nanoUsd > 0n)?.spent.nanoUsd).toBe(
      winner.billedCostNanoUsd
    )
  })

  /*
   * Invariant: when the attempt that applied the key is not the one whose row won it, the row owns the movement: the
   * applying loser leaves it in place, and the budget counts the winner's call once.
   */
  it('leaves a consumption the loser applied in place when the winner row of the same shape stands', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const input = {
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-owned' })
    }
    const winner = await built.service.record(input)
    await defined(built.budgets).release(
      context(),
      { nanoUsd: winner.billedCostNanoUsd, tokens: winner.totalTokens, count: 1 },
      winner.occurredAt,
      'record:k-owned'
    )
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))
    await new Promise((resolve) => setTimeout(resolve, 5))

    await expect(built.service.record(input)).rejects.toThrow('connection reset')

    const [status] = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(defined(status).spent.nanoUsd).toBe(winner.billedCostNanoUsd)
    expect(defined(status).spent.count).toBe(1)
  })

  /*
   * Invariant: a loser gives back the movement of every budget it applied that the winner's call does not match. Two calls of
   * one payer that reuse a key with different features share the tenant-wide budget, but a budget restricted to the loser's
   * feature is the loser's alone.
   */
  it('gives back a feature-restricted budget the winner of another feature never consumed', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, {
      scope: { type: 'tenant', id: 'tenant-1' },
      limitNanoUsd: 1_000_000_000n
    })
    await upsertBudget(built, { features: ['foo'], limitNanoUsd: 1_000_000_000n })
    const winner = await built.service.record({
      usage: normalized(),
      context: context({ feature: 'bar', enforce: true, idempotencyKey: 'k-features' })
    })
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))
    await new Promise((resolve) => setTimeout(resolve, 5))

    await expect(
      built.service.record({
        usage: normalized(),
        context: context({ feature: 'foo', enforce: true, idempotencyKey: 'k-features' })
      })
    ).rejects.toThrow('connection reset')

    const spent = (await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' }))
      .map((status) => status.spent.nanoUsd)
      .sort()
    expect(spent).toEqual([0n, winner.billedCostNanoUsd].sort())
  })

  /*
   * Invariant: a committed call is always counted. When the sweep reclaims the reference of a slow attempt while its append is
   * in flight, the attempt's commit takes the movement again after the row is written, and the call succeeds.
   */
})
