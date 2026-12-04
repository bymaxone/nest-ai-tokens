/**
 * @fileoverview `MeteringService` — the public metering facade (spec §11). It
 * carries the whole lifecycle: the post-hoc `record()` (observe-only, or
 * enforcing post-hoc with `enforce: true`), the pure `estimateCost()`, and the
 * auth-hold flow `hold()` → `capture()` / `release()` plus the `meter()` wrapper,
 * the orchestrated `reverse()`, and the combined `getStatus()`. Per the §11.2
 * side-effect matrix: a hold reserves (budget consume → wallet debit, each step
 * compensated), a capture settles the ±delta and is IDEMPOTENT, a release/reaper
 * restores in full and NEVER bills, and `isSystemCost` rows touch only the ledger
 * and events. Money is bigint nano-USD; no prompt/response text ever reaches the
 * ledger, events, or logs.
 * @layer server
 */

import { randomUUID } from 'node:crypto'
import { Injectable, Logger } from '@nestjs/common'
import type {
  AccessStatus,
  MeteringScope,
  NormalizedUsage,
  ProviderPreset,
  RatingMode,
  UsageRecord,
} from '../../shared'
import { defined } from '../utils/defined'
import { ratedCost } from '../utils/rated-cost'
import { settled } from '../utils/host-settled'
import { AiTokensException } from '../errors'
import { suppliedDetails } from '../utils/detail-text'
import type { CostEstimate, Hold, HoldCaller, HoldEstimate, MeterResult, MeteringContext, OwedEffects } from '../interfaces'
import { isOrphanClaim, lateAppend } from '../utils/orphan-claim'
import { withHashedModel } from '../utils/hashed-model'
import { KeyedSerial } from '../utils/keyed-serial'
import { isAppendWatch } from '../utils/append-watch'
import { assertEstimateCostInput, assertHold, assertMeteringContext, assertObject, assertScopeType, assertText, assertTexts, newVisit } from '../utils/argument-guards'
import { lookupScope, readDatedArgument } from '../utils/date-guards'
import { ESTIMATE_COST_SHAPE } from '../utils/input-fields'
import { max0, minBig } from './budget-math'
import { isHardExhausted } from './budget-status'
import { captureInputs, holdArguments, holdOwnerArguments, recordInput } from '../utils/metering-arguments'
import { fieldOf } from '../utils/field-names'
import { jsonText } from '../utils/json-text'
import { assertCleanRealm } from '../utils/prototype-guard'
import type { ReplayBasis } from '../utils/replay-match'
import { sameScope, scopeOwnsWallet, scopeToWalletRef } from '../utils/scope-wallet'
import type { LedgerService } from './ledger.service'
import { NOOP_EVENT_HOOKS, announceSettleFailure } from './metering-hooks'
import type { MeteringEventHooks } from './metering-hooks'
export type { MeteringEventHooks } from './metering-hooks'
import { clearOwed, reverseOrLeaveOwed, settleOwed } from './owed-effects'
import type { MarkupResolver } from './markup.resolver'
import { buildAppendInput, settlementPatch, withBaseModel } from './record-columns'
import type { RecordOutcome } from './record-replay'
import { heldReplay, replayOf } from './record-replay'
import { MeteringEffects } from './metering-effects'
import { afterFailedAppend, settleFailedHold, unratedRequest } from './metering-failed-write'
import type { FailedWriteDeps } from './metering-failed-write'
import { assertMeterContext, captureRating, holdView, pendingHoldInput, postHocInput, settledOrConflict } from './metering-hold-record'
import type { EstimateCostInput, MeteringServiceOptions, RecordInput } from './metering-inputs'
import { estimateUsage, finalizeCaptureUsage, rateCall, rateCapture, resolveCallMarkup, resolveNormalizedUsage, resolveRecordMarkup } from './metering-rating'
import type { PricingService } from './pricing.service'
import type { TelemetryEmitter } from '../telemetry/otel-emitter'
import { NO_OP_TELEMETRY } from '../telemetry/no-op-telemetry'
import { logEvent } from '../utils/log-event'
import { LOG_EVENTS } from '../utils/log-events'
import { NO_OP_CONTENT_CAPTURE } from './content-capture'
import { UNTRACED, type OperationTrace } from './operation-trace'
import type { ContentCapture } from './content-capture'
import { assertCaller, assertHoldEstimate, checkUsageCounts, resolveHoldEstimate, tokenCountsOf } from './hold-support'
import type { WalletService } from './wallet.service'
import type { BudgetService } from './budget.service'

export type { EstimateCostInput, MeteringServiceOptions, RecordInput } from './metering-inputs'

/** The neutral scope used for an estimate when the caller supplies none. */
const ESTIMATE_SCOPE: MeteringScope = { type: 'tenant', id: '' }

/**
 * The public metering facade — `record()`, `estimateCost()`, `hold()`,
 * `capture()`, `release()`, and the `meter()` wrapper. Wires the pricing,
 * ledger, wallet, and budget services together with the markup and event
 * layers. See file overview for the full lifecycle description.
 */
@Injectable()
export class MeteringService {
  private readonly logger = new Logger(MeteringService.name)
  private readonly effects: MeteringEffects
  /**
   * The newest settlement of each in-flight `(tenantId, idempotencyKey)`; a later call with the same key waits on it.
   * @internal
   */
  private readonly inflight = new KeyedSerial()
  /** The wallet service, or `undefined` when the wallet feature is disabled. */
  private readonly wallets: WalletService | undefined
  /** The budget service, or `undefined` when the budget feature is disabled. */
  private readonly budgets: BudgetService | undefined
  /** The wallet overdraft headroom (0 when wallets are disabled). */
  private readonly overdraftNanoUsd: bigint

  /**
   * @param ledger The append-only ledger service.
   * @param pricing The pricing service (rate resolution).
   * @param markup The per-call markup resolver.
   * @param options The resolved options (rating mode, hold TTL, wallet overdraft).
   * @param events The event hooks; the module wires them to the dispatcher.
   * @param wallets The wallet service, when the wallet feature is enabled.
   * @param budgets The budget service, when the budget feature is enabled.
   * @param now The injected clock (hold expiry).
   * @param telemetry The GenAI telemetry emitter (no-op by default).
   * @param content The content sidecar capture (no-op by default).
   * @param tracing Wraps the consume, hold and settle operations (runs them as they are by default).
   */
  constructor(
    private readonly ledger: LedgerService,
    private readonly pricing: PricingService,
    private readonly markup: MarkupResolver,
    private readonly options: MeteringServiceOptions,
    private readonly events: MeteringEventHooks = NOOP_EVENT_HOOKS,
    wallets?: WalletService | null,
    budgets?: BudgetService | null,
    private readonly now: () => Date = (): Date => new Date(),
    private readonly telemetry: TelemetryEmitter = NO_OP_TELEMETRY,
    private readonly content: ContentCapture = NO_OP_CONTENT_CAPTURE,
    private readonly tracing: OperationTrace = UNTRACED,
  ) {
    this.wallets = wallets ?? undefined
    this.budgets = budgets ?? undefined
    this.effects = new MeteringEffects(this.wallets, this.budgets)
    this.overdraftNanoUsd = options.wallets?.enabled === true ? options.wallets.overdraftNanoUsd : 0n
  }

  /**
   * Post-hoc metering: normalize, rate, apply markup, append a `posted` record, and
   * emit `ai_tokens.usage.recorded`. Observe-only by default; `enforce: true` also
   * consumes budgets and debits the wallet AFTER the ledger write (§11.2 trade-off:
   * a call that already ran can still exceed a limit) — it requires the wallet or
   * budget feature.
   *
   * @param input The usage, its preset/normalizer, and the metering context.
   * @param tracked Not for callers. Every value but the library's own append watch is ignored, neither read nor called.
   * @returns The posted usage record.
   * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when `enforce: true` without wallets/budgets; normalize/rate errors; post-hoc budget/quota/credits errors.
   */
  async record(given: RecordInput, ...tracked: unknown[]): Promise<UsageRecord> {
    const input = recordInput(given)
    assertObject('input', input)
    assertMeteringContext(input.context)
    assertScopeType('context.scope', input.context.scope.type)
    const [watch] = tracked
    const run = async (): Promise<UsageRecord> => (await this.recordSettled(input, isAppendWatch(watch) ? () => { watch.mark() } : undefined)).record
    return input.context.enforce === true ? this.tracing.trace('consume', run) : run()
  }

  /**
   * Run {@link recordOnce} one call at a time per `(tenantId, idempotencyKey)`: a second call with
   * the same key waits for the first to settle, whatever its outcome, then runs its own path, so it
   * finds the row the first one wrote or, if the first failed before writing, records normally. The
   * map holds only keys with a call in flight. The guarantee holds within one service instance;
   * another instance, in this process or another, is not serialized with it.
   * @internal
   */
  private async recordSettled(input: RecordInput, onAppended?: () => void): Promise<RecordOutcome> {
    const key = input.context.idempotencyKey
    if (key === undefined) return this.recordOnce(input, undefined, onAppended)
    return this.inflight.run(jsonText([input.context.tenantId, key]), () => this.recordOnce(input, key, onAppended))
  }

  /**
   * Everything a `record()` call decides before its first await: the config check, the normalized usage, the
   * tier, the instant, the rating mode and the units to rate, in that order.
   * @internal
   */
  private prepareRecord(input: RecordInput): {
    shape: Omit<Parameters<typeof buildAppendInput>[0], 'rating' | 'markup'>
    usageForRating: NormalizedUsage
    mode: RatingMode
    basis: ReplayBasis
  } {
    const { context } = input
    const enforcing = context.enforce === true
    if (enforcing && this.wallets === undefined && this.budgets === undefined) {
      throw new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, {
        reason: 'enforce requires the wallets or budgets feature to be enabled',
      })
    }
    const parsed = resolveNormalizedUsage(input)
    const normalized = withBaseModel(parsed, context.baseModel)
    const serviceTier = context.serviceTier ?? normalized.serviceTier ?? 'standard'
    const occurredAt = input.occurredAt ?? this.now()
    const defaultMode = fieldOf(this.options, 'ratingMode')
    const mode = context.ratingMode ?? input.preset?.ratingMode ?? (defaultMode as RatingMode)
    const ratedUnits: Record<string, number> = { ...normalized.serverToolUse, ...context.extraUnits }
    const usageForRating = checkUsageCounts({ ...normalized, serverToolUse: ratedUnits })
    const basis: ReplayBasis = { providerReported: mode === 'provider-reported', occurredAtSupplied: input.occurredAt !== undefined, responseModel: parsed.model }
    return { shape: { normalized, context, serviceTier, occurredAt, ratedUnits, enforced: enforcing }, usageForRating, mode, basis }
  }

  /**
   * The body of {@link record}, for one call.
   * @internal
   */
  private async recordOnce(input: RecordInput, key: string | undefined, onAppended?: () => void): Promise<RecordOutcome> {
    const { context } = input
    const { shape, usageForRating, mode, basis } = this.prepareRecord(input)
    const { normalized, serviceTier, occurredAt, enforced: enforcing } = shape
    if (key !== undefined) {
      const request = unratedRequest(shape, basis, key)
      const stored = await this.ledger.findByIdempotencyKey(context.tenantId, key)
      if (stored !== null && isOrphanClaim(stored)) throw lateAppend(this.logger, stored)
      if (stored !== null) return { record: replayOf(stored, request, basis), replayed: true }
    }

    const rating = await rateCall(this.pricing, usageForRating, serviceTier, occurredAt, mode, context.baseModel)
    const markup = await resolveCallMarkup(this.markup, context, normalized, serviceTier)
    const appendInput = buildAppendInput({ ...shape, rating, markup })
    const callKey = key ?? randomUUID()
    const enforcement = enforcing ? this.effects.enforcementOf(appendInput, callKey) : null
    if (enforcement !== null) await this.effects.enforce(enforcement)
    let record: UsageRecord
    try {
      record = await this.ledger.append(withHashedModel(appendInput, basis.responseModel), callKey)
    } catch (error) {
      return afterFailedAppend(this.failedWrite(), error, { key, callKey, appendInput, enforcement, basis, onAppended })
    }
    onAppended?.()
    if (enforcement !== null) await this.effects.commitBudget(enforcement)
    if (rating.priceMissing) await this.events.priceMissing(record)
    await this.events.usageRecorded(record)
    this.telemetry.recordUsage(record)
    await this.captureContent(record.id, context.tenantId, input.content)
    return { record, replayed: false }
  }

  /**
   * Pure pre-flight cost estimate — no ledger or event side effects.
   *
   * @param input The hypothetical call.
   * @returns The raw and billed nano-USD estimate.
   */
  async estimateCost(given: EstimateCostInput): Promise<CostEstimate> {
    const input = readDatedArgument(given, ESTIMATE_COST_SHAPE, ['at'], newVisit())
    assertEstimateCostInput(input)
    const serviceTier = input.serviceTier ?? 'standard'
    const at = input.at ?? this.now()
    const usage = estimateUsage(input, serviceTier)
    const rate = await this.pricing.resolveRate({ provider: input.provider, model: input.model, operation: input.operation, serviceTier, at })
    const rawCostNanoUsd = rate === null ? 0n : ratedCost(usage, rate).totalNanoUsd
    const markup = await this.markup.resolve({
      scope: input.scope ?? ESTIMATE_SCOPE,
      provider: input.provider,
      model: input.model,
      operation: input.operation,
      serviceTier,
      ...defined({ feature: input.feature }),
    })
    return { rawCostNanoUsd, billedCostNanoUsd: markup.apply(rawCostNanoUsd) }
  }

  /**
   * Place an auth-hold: rate the estimate, apply markup, reserve budget + wallet
   * headroom (compensated on any step's failure), and write a `pending` ledger
   * record with a TTL (§2.2 step 1). A repeat with the same `idempotencyKey`
   * returns the EXISTING hold without re-reserving — this prioritizes not
   * double-consuming budget/wallet over parameter-conflict detection, so a replay
   * with a CHANGED estimate silently keeps the original reservation (unlike
   * `record()`, whose payload hash rejects a changed payload with 409); settlement
   * still corrects to actuals at capture; a replay of a pending hold with different `extraUnits` conflicts, since its units would be billed,
   * and one of a captured or released hold returns that hold whatever units it names.
   * Holds sharing one key are serialized
   * inside an instance; across instances they can both pass the pre-check and
   * reserve, and the loser of the ledger insert settles by the row the ledger holds
   * for the key (a brief over-reserve window under high contention).
   *
   * @param context The metering context (payer scope, feature).
   * @param estimate One of the three {@link HoldEstimate} variants.
   * @returns The plain, serializable {@link Hold}.
   * @throws {AiTokensException} `AI_TOKENS_BUDGET_EXCEEDED` / `_QUOTA_EXCEEDED` / `_INSUFFICIENT_CREDITS` on a shortfall (prior steps compensated); `AI_TOKENS_IDEMPOTENCY_CONFLICT` for a pending hold replayed with other units.
   */
  async hold(givenContext: MeteringContext, givenEstimate: HoldEstimate): Promise<Hold> {
    const { context, estimate } = holdArguments(givenContext, givenEstimate)
    assertMeteringContext(context)
    assertScopeType('context.scope', context.scope.type)
    assertHoldEstimate(estimate)
    const key = context.idempotencyKey
    return this.tracing.trace('hold', () => (key === undefined ? this.holdOnce(context, estimate) : this.inflight.run(jsonText([context.tenantId, key]), () => this.holdOnce(context, estimate))))
  }

  /**
   * The body of {@link hold}, for one call.
   * @internal
   */
  private async holdOnce(context: MeteringContext, estimate: HoldEstimate): Promise<Hold> {
    if (context.idempotencyKey !== undefined) {
      const existing = await this.ledger.findByIdempotencyKey(context.tenantId, context.idempotencyKey)
      if (existing !== null && isOrphanClaim(existing)) throw lateAppend(this.logger, existing)
      if (existing !== null) return holdView(heldReplay(existing, context.extraUnits), this.options.holds)
    }
    const occurredAt = this.now()
    const resolved = await resolveHoldEstimate(this.pricing, context, estimate, occurredAt)
    const markup = await this.markup.resolve({ scope: context.scope, provider: resolved.provider, model: resolved.model, operation: resolved.operation, serviceTier: resolved.serviceTier, feature: context.feature })
    const billedEstimate = markup.apply(resolved.rawEstimateNanoUsd)
    const isSystemCost = context.isSystemCost ?? false
    const ledgerKey = context.idempotencyKey ?? `hold:${randomUUID()}`
    const delta = { billedNanoUsd: billedEstimate, tokens: resolved.estimatedTokens, count: 1 }
    const attempt = randomUUID()
    if (!isSystemCost) await this.effects.reserveHold(context, delta, ledgerKey, attempt, occurredAt)
    const record = await this.appendPending(context, resolved, billedEstimate, markup.multiplier, occurredAt, ledgerKey, isSystemCost, delta, attempt)
    if (!isSystemCost) await this.effects.commitHoldBudget(context, delta, ledgerKey, attempt, occurredAt)
    return holdView(record, this.options.holds)
  }

  /**
   * Settle a hold with provider-reported actuals (§2.2 step 3). IDEMPOTENT: a repeat
   * on an already-settled hold returns the posted record unchanged. Applies the
   * ±delta between the actual and the reserved estimate to wallet/budget/counter.
   *
   * @param hold The hold to settle; only its id is read, the stored hold must belong to `caller`.
   * @param caller The tenant and payer scope from the host's verified auth context.
   * @param usage The raw provider usage or an already-normalized usage.
   * @param preset The preset normalizing the usage (or provider-reported mode).
   * @param content Optional prompt/completion text for the sidecar (§14.2) — the ONLY text path.
   * @returns The posted usage record.
   * @throws {AiTokensException} `AI_TOKENS_HOLD_NOT_FOUND` (another caller's or missing, indistinguishable), `_HOLD_EXPIRED` (reaped), `_HOLD_ALREADY_SETTLED` (released), `AI_TOKENS_INVALID_CONFIG` for a caller that is not a tenant and a scope.
   */
  capture(givenHold: Hold, givenCaller: HoldCaller, givenUsage: unknown, givenPreset?: ProviderPreset, givenContent?: { prompt?: string; completion?: string }): Promise<UsageRecord> {
    return this.tracing.trace('settle', () => this.captureHold(givenHold, givenCaller, givenUsage, givenPreset, givenContent))
  }

  /**
   * The body of {@link capture}, for one call.
   * @internal
   */
  private async captureHold(givenHold: Hold, givenCaller: HoldCaller, givenUsage: unknown, givenPreset?: ProviderPreset, givenContent?: { prompt?: string; completion?: string }): Promise<UsageRecord> {
    const { hold, caller } = holdOwnerArguments(givenHold, givenCaller)
    const record = await this.loadHoldRecord(hold, caller, 'capture(hold, caller, usage)')
    assertCleanRealm()
    if (record.status !== 'pending') return this.settledOrConflict(record)
    const { usage, preset, content } = captureInputs(givenUsage, givenPreset, givenContent)
    const normalized = await finalizeCaptureUsage(usage, record.totalTokens, preset)
    const { ratedUnits, usageForRating } = captureRating(normalized, record)
    const defaultMode = fieldOf(this.options, 'ratingMode')
    const mode = preset?.ratingMode ?? (defaultMode as RatingMode)
    const rating = await rateCapture(this.pricing, usageForRating, record, mode)
    const markup = await resolveRecordMarkup(this.markup, record)
    assertCleanRealm()
    const counts = tokenCountsOf(usageForRating)
    const patch = settlementPatch(counts, rating, markup, ratedUnits)
    const reservedBilled = record.billedCostNanoUsd
    const reservedTokens = record.totalTokens
    const settled = await this.ledger.transition(record.id, 'pending', 'posted', patch, { reservedBilledNanoUsd: reservedBilled, reservedTokens })
    if (settled === null) return this.settledOrConflict(await this.reload(record.id))
    if (settled.priceMissing) await this.events.priceMissing(settled)
    await this.events.usageRecorded(settled)
    this.telemetry.recordUsage(settled)
    await this.captureContent(settled.id, settled.tenantId, content)
    await this.effects.settleCapture(settled, reservedBilled, reservedTokens, settled.billedCostNanoUsd, settled.totalTokens)
    await clearOwed(this.ledger, this.logger, settled.id)
    return settled
  }

  /** Announce usage that was served and not settled; never throws. @internal Called by `meter()` and `MeteringInterceptor`. */
  reportSettleFailure(hold: Hold | undefined, caller: HoldCaller, error: unknown, where: 'interceptor' | 'meter' = 'interceptor'): Promise<void> {
    return announceSettleFailure({ ledger: this.ledger, events: this.events }, this.logger, { where, ...(hold !== undefined ? { holdId: hold.id } : {}) }, caller, error)
  }

  /**
   * Void a hold: `pending → released`, restoring wallet/budget in full (§2.2 step
   * 4). NEVER bills. A no-op (with a warning) on an already-captured hold; a no-op
   * on an already-released hold. Multi-caller safe via the atomic transition claim.
   *
   * @param hold The hold to void; only its id is read, the stored hold must belong to `caller`.
   * @param caller The tenant and payer scope from the host's verified auth context.
   * @param reason The caller's stated reason (surfaced on `ai_tokens.hold.released`).
   * @throws {AiTokensException} `AI_TOKENS_HOLD_NOT_FOUND` on another caller's or a missing hold (indistinguishable).
   */
  async release(givenHold: Hold, givenCaller: HoldCaller, reason: string): Promise<void> {
    const { hold, caller } = holdOwnerArguments(givenHold, givenCaller)
    assertText('reason', reason)
    const record = await this.loadHoldRecord(hold, caller, 'release(hold, caller, reason)')
    if (record.status === 'posted') {
      logEvent(this.logger, LOG_EVENTS.releaseCapturedHold, 'release() called on an already-captured hold; ignoring (release never bills)', { holdId: record.id })
      return
    }
    if (record.status !== 'pending') return
    const claimed = await this.ledger.transition(record.id, 'pending', 'released', undefined, {})
    if (claimed === null) return
    await this.restoreReleasedHold(claimed, reason, false)
  }

  /**
   * The most common entry point: hold → run `fn` → capture (release on error). With
   * no estimate it skips the hold and runs `record({ enforce: true })` post-hoc.
   *
   * @param fn The metered async function (the LLM call).
   * @param context The metering context (payer scope, feature, preset).
   * @param extract Pull the raw usage out of `fn`'s result.
   * @param estimate The optional hold estimate; omit for the post-hoc enforce path.
   * @returns The function result and its settled usage record.
   */
  async meter<T>(fn: () => Promise<T>, context: MeteringContext, extract: (result: T) => unknown, estimate?: HoldEstimate): Promise<MeterResult<T>> {
    const startedAt = this.now().getTime()
    if (estimate === undefined) {
      assertMeterContext(context)
      const result = await settled(fn(), true)
      const row = { appended: false }
      try {
        const { record: usage, replayed } = await this.recordSettled(postHocInput(context, extract(result)), () => (row.appended = true))
        if (!replayed) this.telemetry.recordDuration(usage, this.now().getTime() - startedAt)
        return { result, usage }
      } catch (error) {
        if (!row.appended) await this.reportSettleFailure(undefined, context, error, 'meter')
        throw error
      }
    }
    const hold = await this.hold(context, estimate)
    let result: T
    try {
      result = await settled(fn(), true)
    } catch (error) {
      await this.release(hold, context, 'metered function threw')
      throw error
    }
    try {
      const usage = await this.capture(hold, context, extract(result), context.preset)
      this.telemetry.recordDuration(usage, this.now().getTime() - startedAt)
      return { result, usage }
    } catch (error) {
      // Release so a failed capture strands no wallet or budget headroom for the TTL (a posted
      // hold is left as it is), then announce the usage. Neither masks the original error.
      try {
        await this.release(hold, context, 'capture failed')
      } catch {
        // The release failed: the original failure is rethrown below, and the hold is left for the reaper.
      }
      await this.reportSettleFailure(hold, context, error, 'meter')
      throw error
    }
  }

  /**
   * Orchestrated compensation (§8.5 step 3): reverse the ledger record, then — for
   * an enforced, non-system record — refund the wallet and release the budget
   * (cost, tokens, and count). ADMIN PLANE (§14.4): the host MUST restrict this to
   * privileged roles; it emits `ai_tokens.usage.reversed` and `ai_tokens.audit`.
   * Cross-store effects run in sequence; a leg that fails keeps the effects-owed marker
   * and the settlement sweep retries it, and deterministic keys make retries safe.
   *
   * @param usageRecordId The posted record to reverse.
   * @param reason The caller's stated reason.
   * @returns The compensating record.
   * @throws {AiTokensException} `AI_TOKENS_IDEMPOTENCY_CONFLICT` when the record is missing, not `posted`, or itself compensating.
   */
  async reverse(usageRecordId: string, reason: string): Promise<UsageRecord> {
    assertTexts({ usageRecordId, reason })
    const compensating = await this.ledger.reverse(usageRecordId, reason, { reason })
    const original = await this.ledger.findById(usageRecordId)
    if (original !== null && original.enforced && !original.isSystemCost) await reverseOrLeaveOwed({ ledger: this.ledger, effects: this.effects, events: this.events }, this.logger, original, reason, compensating.id)
    else await clearOwed(this.ledger, this.logger, compensating.id)
    await this.events.usageReversed(original ?? compensating, compensating.id, reason)
    await this.events.audit('ai_tokens.usage.reversed', { tenantId: compensating.tenantId, usageRecordId, reversalRecordId: compensating.id, reason })
    return compensating
  }

  /**
   * Combined wallet + budget status (§10.6) — the usage-meter data source. No side
   * effects. The wallet section is absent when wallets are disabled or the scope is
   * a `'key'` (keys spend their owner's wallet). `hasAccess` is false with
   * `blockedBy` set when the wallet or a hard budget is exhausted.
   *
   * @param tenantId The owning tenant.
   * @param scope The scope to report for.
   * @returns The combined access status.
   */
  async getStatus(tenantId: string, scope: MeteringScope): Promise<AccessStatus> {
    assertCleanRealm()
    const own = lookupScope(tenantId, scope)
    assertScopeType('scope', own.type)
    const budgets = this.budgets !== undefined ? await this.budgets.status(tenantId, own) : []
    const wallet = await this.walletSection(tenantId, own)
    const budgetBlocked = budgets.some((status) => isHardExhausted(status))
    const walletBlocked = wallet !== undefined && wallet.balanceNanoUsd + wallet.overdraftRemainingNanoUsd <= 0n
    const blockedBy = walletBlocked ? 'wallet' : budgetBlocked ? 'budget' : undefined
    return { hasAccess: blockedBy === undefined, ...(blockedBy !== undefined ? { blockedBy } : {}), ...(wallet !== undefined ? { wallet } : {}), budgets }
  }

  /**
   * Restore a reclaimed hold and announce it — the shared code path for `release()`
   * and the hold reaper (§8.3). The caller has already won the `pending → released`
   * transition claim.
   *
   * @param record The just-released record (carries the reserved amounts).
   * @param reason The stated reason.
   * @param expired True when reclaimed by the reaper (vs an explicit release).
   */
  async restoreReleasedHold(record: UsageRecord, reason: string, expired: boolean): Promise<void> {
    await this.effects.restoreHold(record)
    await this.events.holdReleased(record, reason, expired)
    await clearOwed(this.ledger, this.logger, record.id)
  }

  /**
   * Finish the effects of a row whose marker the sweep found: the same keyed legs as the inline path, then the marker is cleared.
   *
   * @param owed The owed row with the values its marker kept.
   */
  settleOwedEffects(owed: OwedEffects): Promise<void> {
    return settleOwed({ ledger: this.ledger, effects: this.effects, events: this.events }, owed)
  }

  /** Reserve the pending ledger row, compensating the reservation if the insert fails. */
  private async appendPending(
    context: MeteringContext,
    resolved: Awaited<ReturnType<typeof resolveHoldEstimate>>,
    billedEstimate: bigint,
    markupMultiplier: number,
    occurredAt: Date,
    ledgerKey: string,
    isSystemCost: boolean,
    delta: { billedNanoUsd: bigint; tokens: number; count: number },
    attempt: string,
  ): Promise<UsageRecord> {
    try {
      return await this.ledger.append(pendingHoldInput(context, resolved, billedEstimate, markupMultiplier, occurredAt, isSystemCost), ledgerKey)
    } catch (error) {
      if (!isSystemCost) await settleFailedHold(this.failedWrite(), error, { context, delta, ledgerKey, occurredAt, attempt })
      throw error
    }
  }

  /** The collaborators a failed ledger write is settled with. */
  private failedWrite(): FailedWriteDeps {
    return { ledger: this.ledger, effects: this.effects, logger: this.logger }
  }

  /**
   * Load a hold's record for `caller`: a hold that is missing or that another caller owns is HOLD_NOT_FOUND (§14.4),
   * the same answer for both, and a caller that is not a tenant and a scope is a configuration error. Only `hold.id` is read; the tenant and scope on the object are not evidence.
   */
  private async loadHoldRecord(hold: Hold, caller: HoldCaller, signature: string): Promise<UsageRecord> {
    assertHold(hold)
    assertCaller(caller, signature)
    const record = await this.ledger.findById(hold.id)
    if (record !== null && record.tenantId === caller.tenantId && sameScope(record.scope, caller.scope)) return record
    throw new AiTokensException('AI_TOKENS_HOLD_NOT_FOUND', undefined, suppliedDetails({ holdId: hold.id }))
  }

  /** Dispatch a non-pending hold record: posted → idempotent return; released → expired/settled. */
  private settledOrConflict(record: UsageRecord): UsageRecord {
    return settledOrConflict(record, this.options.holds, this.now)
  }

  /** Reload a record by id, or fail HOLD_NOT_FOUND when it vanished mid-capture. */
  private async reload(id: string): Promise<UsageRecord> {
    const record = await this.ledger.findById(id)
    if (record === null) throw new AiTokensException('AI_TOKENS_HOLD_NOT_FOUND', undefined, suppliedDetails({ holdId: id }))
    return record
  }

  /** Forward host-supplied prompt/completion text to the opt-in content sidecar (§14.2). */
  private async captureContent(usageRecordId: string, tenantId: string, content?: { prompt?: string; completion?: string }): Promise<void> {
    if (content === undefined) return
    await this.content.capture({ usageRecordId, tenantId, prompt: content.prompt, completion: content.completion })
  }

  /** Build the wallet section of an {@link AccessStatus}, or `undefined` when wallets are off / scope is a key. */
  private async walletSection(tenantId: string, scope: MeteringScope): Promise<AccessStatus['wallet'] | undefined> {
    if (this.wallets === undefined || !scopeOwnsWallet(scope)) return undefined
    const balance = await this.wallets.getBalance(scopeToWalletRef(tenantId, scope))
    const overdraftRemainingNanoUsd = this.overdraftNanoUsd + minBig(balance.nanoUsd, 0n)
    return { balanceNanoUsd: balance.nanoUsd, credits: balance.credits, overdraftRemainingNanoUsd: max0(overdraftRemainingNanoUsd) }
  }
}
