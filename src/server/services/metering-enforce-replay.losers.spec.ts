/**
 * A retry of a `record({ enforce: true })` call whose enforcement was refused is refused again, and a call that was
 * enforced is replayed without a second debit or consume: the budget consumption of a call that lost a race to the same key and
 * the ledger failures that leave it unsaid whether the row was written. The ledger row of an enforced record exists only when
 * the wallet and the budget accepted it, so a stored row is the proof that the call was enforced.
 * @layer test
 */
import {
  build,
  balance,
  context,
  grant,
  normalized,
  seedGpt5,
  upsertBudget,
  ESTIMATE_A
} from '../../../test/fakes/metering-enforce-replay-fixtures'
import { defined } from '../../../test/fakes/defined'
import type { NormalizedUsage } from '../../shared'
import type { MeteringContext } from '../interfaces'

describe('record({ enforce: true }) retries', () => {
  it('counts a call whose budget reference was reclaimed while its append was in flight', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const taken: { key: string; budgetId: string; attempt: string }[] = []
    const consume = built.budgetStore.consumeWindowOnce.bind(built.budgetStore)
    jest.spyOn(built.budgetStore, 'consumeWindowOnce').mockImplementation((reference, ...rest) => {
      taken.push(reference)
      return consume(reference, ...rest)
    })
    const append = built.ledgerStore.append.bind(built.ledgerStore)
    jest.spyOn(built.ledgerStore, 'append').mockImplementationOnce(async (...args) => {
      for (const reference of taken) await built.budgetStore.dropReference(reference)
      return append(...args)
    })

    const record = await built.service.record({
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-slow' })
    })

    const [status] = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(defined(status).spent.nanoUsd).toBe(record.billedCostNanoUsd)
    expect(defined(status).spent.count).toBe(1)
  })

  /*
   * Invariant: two calls with one key that name no occurredAt, of the same payer, feature and amount, are one call: whichever
   * appends first, the loser's references end in the winner's and the window counts exactly one.
   */
  it('counts the window once for two identical keyed calls that name no instant, whichever of them wins', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const input = {
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-twin' })
    }
    const winner = await built.service.record(input)
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null)
    await new Promise((resolve) => setTimeout(resolve, 5))

    const loser = await built.service.record(input)

    expect(loser.id).toBe(winner.id)
    const [status] = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(defined(status).spent.nanoUsd).toBe(winner.billedCostNanoUsd)
    expect(defined(status).spent.count).toBe(1)
    await defined(built.budgets).release(
      context(),
      { nanoUsd: winner.billedCostNanoUsd, tokens: winner.totalTokens, count: 1 },
      winner.occurredAt,
      'record:k-twin'
    )
    expect(
      defined((await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' }))[0])
        .spent.count
    ).toBe(0)
  })

  it('leaves the winner budget consumption alone when the loser meets its row and no wallet is bound', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const input = {
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-b2' })
    }
    const winner = await built.service.record(input)
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))
    await new Promise((resolve) => setTimeout(resolve, 5))

    await expect(built.service.record(input)).rejects.toThrow('connection reset')

    const [status] = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(defined(status).spent.nanoUsd).toBe(winner.billedCostNanoUsd)
    expect(defined(status).spent.count).toBe(1)
  })

  it('gives its budget consumption back when the row found after a generic append error belongs to another attempt', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const input = {
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-11' })
    }
    const winner = await built.service.record(input)
    // The loser misses the winner's row at the replay lookup, then its own append fails for a reason that is not the key.
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))
    await new Promise((resolve) => setTimeout(resolve, 5))

    await expect(built.service.record(input)).rejects.toThrow('connection reset')

    const [status] = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(defined(status).spent.nanoUsd).toBe(winner.billedCostNanoUsd)
    expect(await balance(built)).toBe(10_000_000_000n - winner.billedCostNanoUsd)
  })

  /**
   * The losing attempt of a same-key race keeps its wallet debit only when the winning row holds a debit of the same
   * wallet to share. Each row is a winner that holds none, so the loser's debit was its own and must be refunded.
   */
  it.each<{ name: string; winner: Partial<MeteringContext>; usage: Partial<NormalizedUsage> }>([
    {
      name: 'a winner that paid another payer',
      winner: { scope: { type: 'user', id: 'u2' } },
      usage: {}
    },
    { name: 'a winner that was not enforced', winner: { enforce: false }, usage: {} },
    { name: 'a winner that is a system cost', winner: { isSystemCost: true }, usage: {} },
    { name: 'a winner that cost nothing', winner: {}, usage: { inputTokens: 0, outputTokens: 0 } }
  ])('refunds the debit of a losing enforced call against $name', async ({ winner, usage }) => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n, 'u1')
    await grant(built, 10_000_000_000n, 'u2')
    await built.service.record({
      usage: normalized(usage),
      context: context({ enforce: true, idempotencyKey: 'k-12', ...winner })
    })
    // The loser pays from the default wallet, misses the winner's row at the replay lookup and loses the append.
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null)

    await expect(
      built.service.record({
        usage: normalized(),
        context: context({ enforce: true, idempotencyKey: 'k-12' })
      })
    ).rejects.toThrow()

    expect(await balance(built)).toBe(10_000_000_000n)
  })

  /** A supplied instant is part of the call: a row of another instant is not this call, and the attempt's own count is given back. */
  it('gives back the count of a failed attempt that supplied another instant than the stored row', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const call = context({ enforce: true, idempotencyKey: 'k-instant' })
    const first = new Date()
    const winner = await built.service.record({
      usage: normalized(),
      context: call,
      occurredAt: first
    })
    const delta = { nanoUsd: winner.billedCostNanoUsd, tokens: winner.totalTokens, count: 1 }
    await defined(built.budgets).release(context(), delta, winner.occurredAt, 'record:k-instant')
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))

    await expect(
      built.service.record({
        usage: normalized(),
        context: call,
        occurredAt: new Date(first.getTime() + 1)
      })
    ).rejects.toThrow('connection reset')

    const [status] = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(defined(status).spent.count).toBe(0)
  })

  it('keeps the charge of a call without a key whose ledger append committed before the error reached the caller', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n)
    const append = built.ledgerStore.append.bind(built.ledgerStore)
    jest.spyOn(built.ledgerStore, 'append').mockImplementationOnce(async (...args) => {
      await append(...args)
      throw new Error('timed out after commit')
    })

    await expect(
      built.service.record({ usage: normalized(), context: context({ enforce: true }) })
    ).rejects.toThrow('timed out after commit')

    const [row] = await built.ledgerStore.query({ tenantId: 'tenant-1' })
    expect(row).toBeDefined()
    expect(await balance(built)).toBe(10_000_000_000n - defined(row).billedCostNanoUsd)
  })

  it('charges and records every call without a key, so the generated ledger key is never a replay key', async () => {
    const built = build({ wallets: true, budgets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const input = { usage: normalized(), context: context({ enforce: true }) }

    const first = await built.service.record(input)
    const second = await built.service.record(input)

    expect(second.id).not.toBe(first.id)
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey)
    expect(await balance(built)).toBe(
      10_000_000_000n - first.billedCostNanoUsd - second.billedCostNanoUsd
    )
    const [status] = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(defined(status).spent.nanoUsd).toBe(first.billedCostNanoUsd + second.billedCostNanoUsd)
  })

  it('refunds the record debit of a losing enforced call when the winning row is a pending hold', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n)
    const hold = await built.service.hold(context({ idempotencyKey: 'k-15' }), ESTIMATE_A)
    const afterHold = await balance(built)
    expect(afterHold).toBeLessThan(10_000_000_000n)
    // A record with the same key misses the pending hold at the replay lookup and loses the append.
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null)

    await expect(
      built.service.record({
        usage: normalized(),
        context: context({ enforce: true, idempotencyKey: 'k-15' })
      })
    ).rejects.toThrow()

    expect(await balance(built)).toBe(afterHold)
    await built.service.release(hold, context(), 'test')
    expect(await balance(built)).toBe(10_000_000_000n)
  })

  it('compensates a losing enforced call of another payer even when the winner carries the same instant', async () => {
    const instant = new Date(Date.now() + 60_000)
    const built = build({ wallets: true, clock: () => instant })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n, 'u1')
    await grant(built, 10_000_000_000n, 'u2')
    await built.service.record({
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-17' }),
      occurredAt: instant
    })
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))

    await expect(
      built.service.record({
        usage: normalized(),
        context: context({
          enforce: true,
          idempotencyKey: 'k-17',
          scope: { type: 'user', id: 'u2' }
        }),
        occurredAt: instant
      })
    ).rejects.toThrow('connection reset')

    const u2 = await defined(built.wallets).getBalance({
      tenantId: 'tenant-1',
      ownerType: 'user',
      ownerId: 'u2'
    })
    expect(u2.nanoUsd).toBe(10_000_000_000n)
  })

  it('moves nothing and rethrows the original error when the ledger cannot say whether the row was written', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))
    jest
      .spyOn(built.ledgerStore, 'findByIdempotencyKey')
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('still down'))

    await expect(
      built.service.record({
        usage: normalized(),
        context: context({ enforce: true, idempotencyKey: 'k-10' })
      })
    ).rejects.toThrow('connection reset')

    const [status] = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(defined(status).spent.nanoUsd).toBeGreaterThan(0n)
  })

  it('rethrows a ledger failure of a call that was not enforced, and moves nothing', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))

    await expect(
      built.service.record({ usage: normalized(), context: context({ idempotencyKey: 'k-6' }) })
    ).rejects.toThrow('connection reset')

    expect(await balance(built)).toBe(10_000_000_000n)
  })

  it('keeps the wallet debit of the attempt that appended when two attempts with the same key race', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n)
    const input = {
      usage: normalized(),
      context: context({ enforce: true, idempotencyKey: 'k-7' })
    }
    const winner = await built.service.record(input)
    // The loser passes the replay lookup before the winner's row exists, then meets it at the append.
    const lookup = jest.spyOn(built.ledgerStore, 'findByIdempotencyKey')
    lookup.mockResolvedValueOnce(null)

    const loser = await built.service.record(input)

    expect(loser.id).toBe(winner.id)
    expect(await balance(built)).toBe(10_000_000_000n - winner.billedCostNanoUsd)
  })
})
