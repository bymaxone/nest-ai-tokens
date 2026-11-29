/**
 * A retry of a `record({ enforce: true })` call whose enforcement was refused is refused again, and a call that was
 * enforced is replayed without a second debit or consume. The ledger row of an enforced record exists only when the
 * wallet and the budget accepted it, so a stored row is the proof that the call was enforced.
 * @layer test
 */
import type { AiTokensErrorResponse, Budget, NormalizedUsage } from '../../shared'
import { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import { InMemoryPricingStore } from '../../../test/fakes/in-memory-pricing-store'
import { InMemoryWalletStore } from '../../../test/fakes/in-memory-wallet-store'
import { InMemoryBudgetStore } from '../../../test/fakes/in-memory-budget-store'
import type { ResolvedAiTokensOptions } from '../config'
import type { HoldEstimate, IContentStore, ITelemetrySink, MeteringContext } from '../interfaces'
import { ContentCapture } from './content-capture'
import { TelemetryEmitter } from '../telemetry/otel-emitter'
import type { AiTokensException } from '../errors'
import { BudgetService } from './budget.service'
import { LedgerService } from './ledger.service'
import { MarkupResolver } from './markup.resolver'
import { MeteringService, type MeteringEventHooks } from './metering.service'
import { PricingService } from './pricing.service'
import { WalletService } from './wallet.service'
import { defined } from '../../../test/fakes/defined'

/** Read the typed error code from a thrown `AiTokensException`. */
function codeOf(error: unknown): string {
  return ((error as AiTokensException).getResponse() as AiTokensErrorResponse).error.code
}

/** A representative metering context; `over` replaces any field. */
function context(over: Partial<MeteringContext> = {}): MeteringContext {
  return { tenantId: 'tenant-1', scope: { type: 'user', id: 'u1' }, feature: 'chat.reply', ...over }
}

/** Build a complete `NormalizedUsage` for already-normalized inputs. */
function normalized(over: Partial<NormalizedUsage> = {}): NormalizedUsage {
  return {
    provider: 'openai',
    model: 'gpt-5',
    operation: 'chat',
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
    ...over,
  }
}


/** The event hooks as jest mocks. */
type MockEvents = { [K in keyof MeteringEventHooks]: jest.Mock }

/** The service-under-test plus its collaborators for assertions. */
interface Built {
  service: MeteringService
  ledgerStore: InMemoryLedgerStore
  pricingStore: InMemoryPricingStore
  walletStore: InMemoryWalletStore
  budgetStore: InMemoryBudgetStore
  wallets: WalletService | undefined
  budgets: BudgetService | undefined
  events: MockEvents
  now: () => Date
}

/** Build a MeteringService over in-memory stores; enable wallets/budgets on demand. */
function build(
  opts: {
    markup?: number
    strict?: boolean
    ratingMode?: 'rate-table' | 'provider-reported'
    wallets?: boolean
    budgets?: boolean
    overdraft?: bigint
    ttlSeconds?: number
    clock?: () => Date
    telemetry?: ITelemetrySink
    content?: IContentStore
  } = {},
): Built {
  const now = opts.clock ?? ((): Date => new Date())
  const ledgerStore = new InMemoryLedgerStore()
  const pricingStore = new InMemoryPricingStore()
  const walletStore = new InMemoryWalletStore({ now })
  const budgetStore = new InMemoryBudgetStore({ now })
  const options = {
    ratingMode: opts.ratingMode ?? 'rate-table',
    markup: opts.markup ?? 1,
    ledger: { hashChain: false },
    pricing: { strict: opts.strict ?? true, seedFromSnapshot: false, cacheTtlMs: 300_000, modelAliases: {} },
    holds: { ttlSeconds: opts.ttlSeconds ?? 3_600, reaperIntervalSeconds: 300 },
    wallets: opts.wallets
      ? { enabled: true, creditRateNanoUsd: 1_000_000_000n, overdraftNanoUsd: opts.overdraft ?? 0n, burnOrder: 'expiry' }
      : { enabled: false },
    budgets: opts.budgets ? { enabled: true, defaultPolicy: 'block', alertThresholds: [0.8, 1], failClosed: true } : { enabled: false },
  } as ResolvedAiTokensOptions
  const ledger = new LedgerService(ledgerStore, options)
  const wallets = opts.wallets ? new WalletService(walletStore, options.wallets as never) : undefined
  const budgets = opts.budgets ? new BudgetService(budgetStore, ledger, options.budgets as never, now) : undefined
  const events: MockEvents = {
    usageRecorded: jest.fn(() => Promise.resolve()),
    priceMissing: jest.fn(() => Promise.resolve()),
    holdReleased: jest.fn(() => Promise.resolve()),
    usageReversed: jest.fn(() => Promise.resolve()), settleFailed: jest.fn(() => Promise.resolve()),
    audit: jest.fn(() => Promise.resolve()),
  }
  const telemetry = new TelemetryEmitter(opts.telemetry ?? null)
  const content = new ContentCapture(opts.content !== undefined ? { enabled: true, store: opts.content, ttlSeconds: 3_600 } : { enabled: false })
  const service = new MeteringService(ledger, new PricingService(options, pricingStore), new MarkupResolver(options), options, events, wallets, budgets, now, telemetry, content)
  return { service, ledgerStore, pricingStore, walletStore, budgetStore, wallets, budgets, events, now }
}

/** Seed a gpt-5 chat price ($1.25/M input, $10/M output). */
async function seedGpt5(store: InMemoryPricingStore, model = 'gpt-5'): Promise<void> {
  await store.upsertPrice({
    provider: 'openai',
    model,
    operation: 'chat',
    serviceTier: 'standard',
    inputNanoUsdPerMillion: 1_250_000_000n,
    outputNanoUsdPerMillion: 10_000_000_000n,
    effectiveFrom: new Date(0),
  })
}

/** Grant a wallet for the default user scope. */
async function grant(built: Built, amountNanoUsd: bigint, ownerId = 'u1'): Promise<void> {
  await built.wallets?.grant(
    { tenantId: 'tenant-1', ownerType: 'user', ownerId },
    { amountNanoUsd, idempotencyKey: `grant-${ownerId}-${amountNanoUsd.toString()}`, reason: 'seed' },
  )
}

/** Upsert a tenant-wide budget with the given limits. */
function upsertBudget(built: Built, over: Partial<Budget> = {}): Promise<Budget> {
  return defined(built.budgets).upsertBudget({
    tenantId: 'tenant-1',
    scope: { type: 'tenant', id: 'tenant-1' },
    window: 'month',
    limitNanoUsd: 1_000_000_000n,
    ...over,
  })
}


/** The variant-A estimate for a 1000-in / 500-out gpt-5 chat call. */
const ESTIMATE_A: HoldEstimate = { provider: 'openai', model: 'gpt-5', operation: 'chat', inputTokens: 1000, maxOutputTokens: 500 }

const WALLET = { tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u1' } as const

/** The wallet balance in nano-USD. */
async function balance(built: Built): Promise<bigint> {
  return (await defined(built.wallets).getBalance(WALLET)).nanoUsd
}

/** The error code a rejected promise carries, or `'ok'` when it resolved. */
async function outcome(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
    return 'ok'
  } catch (error) {
    return codeOf(error)
  }
}

describe('record({ enforce: true }) retries', () => {
  it('refuses a retry of a call the wallet refused, and keeps no row for it', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 1n)
    const input = { usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-1' }) }

    expect(await outcome(built.service.record(input))).toBe('AI_TOKENS_INSUFFICIENT_CREDITS')
    expect(await outcome(built.service.record(input))).toBe('AI_TOKENS_INSUFFICIENT_CREDITS')

    expect(await balance(built)).toBe(1n)
    expect(await built.ledgerStore.findByIdempotencyKey('tenant-1', 'k-1')).toBeNull()
  })

  it('accepts the retry once the wallet is funded, and debits once however often it is replayed', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 1n)
    const input = { usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-2' }) }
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
    const input = { usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-3' }) }

    expect(await outcome(built.service.record(input))).toBe('AI_TOKENS_BUDGET_EXCEEDED')
    expect(await outcome(built.service.record(input))).toBe('AI_TOKENS_BUDGET_EXCEEDED')
    expect(await built.ledgerStore.findByIdempotencyKey('tenant-1', 'k-3')).toBeNull()
  })

  it('consumes the budget once when an accepted call is retried', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const input = { usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-4' }) }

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
    const input = { usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-5' }) }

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

    await expect(built.service.record({ usage: normalized(), context: context({ enforce: true }) })).rejects.toThrow('connection reset')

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
    const input = { usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-9' }) }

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
    const input = { usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-b1' }) }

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
    const other = await built.service.record({ usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-other' }) })
    const stored = await built.ledgerStore.findById(other.id)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce({ ...defined(stored), occurredAt: new Date(clock().getTime() + 1) })

    await expect(built.service.record({ usage: normalized(), context: context({ enforce: true }) })).rejects.toThrow('connection reset')

    expect(await balance(built)).toBe(10_000_000_000n - other.billedCostNanoUsd)
  })

  /** A row of another payer that carries this attempt's instant is not this attempt's own either. */
  it('refunds a call without a key when the row found after the error belongs to another payer', async () => {
    const clock = (): Date => new Date('2026-06-15T00:00:00.000Z')
    const built = build({ wallets: true, budgets: true, clock })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const other = await built.service.record({ usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-other' }) })
    const stored = await built.ledgerStore.findById(other.id)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce({ ...defined(stored), scope: { type: 'user', id: 'u2' } })

    await expect(built.service.record({ usage: normalized(), context: context({ enforce: true }) })).rejects.toThrow('connection reset')

    expect(await balance(built)).toBe(10_000_000_000n - other.billedCostNanoUsd)
  })

  /*
   * Invariant: a loser gives back only the budget movement it applied. Two payers that reuse one key under a tenant-wide
   * budget share the application of that budget, and the loser that only replayed the winner's leaves it alone.
   */
  it('leaves the tenant-wide budget consumption of another payer alone when the loser only replayed it', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { scope: { type: 'tenant', id: 'tenant-1' }, limitNanoUsd: 1_000_000_000n })
    const winner = await built.service.record({ usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-shared' }) })
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))
    await new Promise((resolve) => setTimeout(resolve, 5))

    await expect(
      built.service.record({ usage: normalized(), context: context({ scope: { type: 'user', id: 'u2' }, enforce: true, idempotencyKey: 'k-shared' }) }),
    ).rejects.toThrow('connection reset')

    const statuses = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(statuses.find((status) => status.spent.nanoUsd > 0n)?.spent.nanoUsd).toBe(winner.billedCostNanoUsd)
  })

  /*
   * Invariant: when the attempt that applied the key is not the one whose row won it, the row owns the movement: the
   * applying loser leaves it in place, and the budget counts the winner's call once.
   */
  it('leaves a consumption the loser applied in place when the winner row of the same shape stands', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const input = { usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-owned' }) }
    const winner = await built.service.record(input)
    await defined(built.budgets).release(context(), { nanoUsd: winner.billedCostNanoUsd, tokens: winner.totalTokens, count: 1 }, winner.occurredAt, 'record:k-owned')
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
    await upsertBudget(built, { scope: { type: 'tenant', id: 'tenant-1' }, limitNanoUsd: 1_000_000_000n })
    await upsertBudget(built, { features: ['foo'], limitNanoUsd: 1_000_000_000n })
    const winner = await built.service.record({ usage: normalized(), context: context({ feature: 'bar', enforce: true, idempotencyKey: 'k-features' }) })
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))
    await new Promise((resolve) => setTimeout(resolve, 5))

    await expect(
      built.service.record({ usage: normalized(), context: context({ feature: 'foo', enforce: true, idempotencyKey: 'k-features' }) }),
    ).rejects.toThrow('connection reset')

    const spent = (await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })).map((status) => status.spent.nanoUsd).sort()
    expect(spent).toEqual([0n, winner.billedCostNanoUsd].sort())
  })

  /*
   * Invariant: a committed call is always counted. When the sweep reclaims the reference of a slow attempt while its append is
   * in flight, the attempt's commit takes the movement again after the row is written, and the call succeeds.
   */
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

    const record = await built.service.record({ usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-slow' }) })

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
    const input = { usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-twin' }) }
    const winner = await built.service.record(input)
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null)
    await new Promise((resolve) => setTimeout(resolve, 5))

    const loser = await built.service.record(input)

    expect(loser.id).toBe(winner.id)
    const [status] = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(defined(status).spent.nanoUsd).toBe(winner.billedCostNanoUsd)
    expect(defined(status).spent.count).toBe(1)
    await defined(built.budgets).release(context(), { nanoUsd: winner.billedCostNanoUsd, tokens: winner.totalTokens, count: 1 }, winner.occurredAt, 'record:k-twin')
    expect(defined((await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' }))[0]).spent.count).toBe(0)
  })

  it('leaves the winner budget consumption alone when the loser meets its row and no wallet is bound', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const input = { usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-b2' }) }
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
    const input = { usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-11' }) }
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
    { name: 'a winner that paid another payer', winner: { scope: { type: 'user', id: 'u2' } }, usage: {} },
    { name: 'a winner that was not enforced', winner: { enforce: false }, usage: {} },
    { name: 'a winner that is a system cost', winner: { isSystemCost: true }, usage: {} },
    { name: 'a winner that cost nothing', winner: {}, usage: { inputTokens: 0, outputTokens: 0 } },
  ])('refunds the debit of a losing enforced call against $name', async ({ winner, usage }) => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n, 'u1')
    await grant(built, 10_000_000_000n, 'u2')
    await built.service.record({ usage: normalized(usage), context: context({ enforce: true, idempotencyKey: 'k-12', ...winner }) })
    // The loser pays from the default wallet, misses the winner's row at the replay lookup and loses the append.
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null)

    await expect(built.service.record({ usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-12' }) })).rejects.toThrow()

    expect(await balance(built)).toBe(10_000_000_000n)
  })

  /** A supplied instant is part of the call: a row of another instant is not this call, and the attempt's own count is given back. */
  it('gives back the count of a failed attempt that supplied another instant than the stored row', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    const call = context({ enforce: true, idempotencyKey: 'k-instant' })
    const first = new Date()
    const winner = await built.service.record({ usage: normalized(), context: call, occurredAt: first })
    const delta = { nanoUsd: winner.billedCostNanoUsd, tokens: winner.totalTokens, count: 1 }
    await defined(built.budgets).release(context(), delta, winner.occurredAt, 'record:k-instant')
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))

    await expect(built.service.record({ usage: normalized(), context: call, occurredAt: new Date(first.getTime() + 1) })).rejects.toThrow('connection reset')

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

    await expect(built.service.record({ usage: normalized(), context: context({ enforce: true }) })).rejects.toThrow('timed out after commit')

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
    expect(await balance(built)).toBe(10_000_000_000n - first.billedCostNanoUsd - second.billedCostNanoUsd)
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

    await expect(built.service.record({ usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-15' }) })).rejects.toThrow()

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
    await built.service.record({ usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-17' }), occurredAt: instant })
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))

    await expect(
      built.service.record({ usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-17', scope: { type: 'user', id: 'u2' } }), occurredAt: instant }),
    ).rejects.toThrow('connection reset')

    const u2 = await defined(built.wallets).getBalance({ tenantId: 'tenant-1', ownerType: 'user', ownerId: 'u2' })
    expect(u2.nanoUsd).toBe(10_000_000_000n)
  })

  it('moves nothing and rethrows the original error when the ledger cannot say whether the row was written', async () => {
    const built = build({ budgets: true })
    await seedGpt5(built.pricingStore)
    await upsertBudget(built, { limitNanoUsd: 1_000_000_000n })
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))
    jest.spyOn(built.ledgerStore, 'findByIdempotencyKey').mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('still down'))

    await expect(built.service.record({ usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-10' }) })).rejects.toThrow('connection reset')

    const [status] = await defined(built.budgets).status('tenant-1', { type: 'user', id: 'u1' })
    expect(defined(status).spent.nanoUsd).toBeGreaterThan(0n)
  })

  it('rethrows a ledger failure of a call that was not enforced, and moves nothing', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n)
    jest.spyOn(built.ledgerStore, 'append').mockRejectedValueOnce(new Error('connection reset'))

    await expect(built.service.record({ usage: normalized(), context: context({ idempotencyKey: 'k-6' }) })).rejects.toThrow('connection reset')

    expect(await balance(built)).toBe(10_000_000_000n)
  })

  it('keeps the wallet debit of the attempt that appended when two attempts with the same key race', async () => {
    const built = build({ wallets: true })
    await seedGpt5(built.pricingStore)
    await grant(built, 10_000_000_000n)
    const input = { usage: normalized(), context: context({ enforce: true, idempotencyKey: 'k-7' }) }
    const winner = await built.service.record(input)
    // The loser passes the replay lookup before the winner's row exists, then meets it at the append.
    const lookup = jest.spyOn(built.ledgerStore, 'findByIdempotencyKey')
    lookup.mockResolvedValueOnce(null)

    const loser = await built.service.record(input)

    expect(loser.id).toBe(winner.id)
    expect(await balance(built)).toBe(10_000_000_000n - winner.billedCostNanoUsd)
  })
})
