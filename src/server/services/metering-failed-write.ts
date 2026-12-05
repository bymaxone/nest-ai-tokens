/**
 * @fileoverview What `MeteringService` does after a ledger append threw: decide from the row the ledger
 * holds for the key whether to replay it, keep the charge, or undo it. The collaborators are passed in,
 * and the order of every read and compensation is part of the contract.
 * @layer server
 */

import type { Logger } from '@nestjs/common'
import type { NewUsageRecord } from '../../shared'
import type { MeteringContext } from '../interfaces'
import { isOrphanClaim, lateAppend } from '../utils/orphan-claim'
import type { ReplayBasis } from '../utils/replay-match'
import { sameScope } from '../utils/scope-wallet'
import type { LedgerAppendInput, LedgerService } from './ledger.service'
import type { EffectDelta, Enforcement, MeteringEffects } from './metering-effects'
import type { RecordOutcome } from './record-replay'
import {
  NEUTRAL_MARKUP,
  isIdempotencyConflict,
  replayOf,
  rowAfterFailure,
  unratedFor
} from './record-replay'
import { buildAppendInput } from './record-columns'
import { sumTokenCounts } from './hold-support'

/** The collaborators a failed write is settled with. */
export interface FailedWriteDeps {
  ledger: LedgerService
  effects: MeteringEffects
  logger: Logger
}

/** The call whose ledger append threw. */
export interface FailedAppend {
  key: string | undefined
  callKey: string
  appendInput: LedgerAppendInput
  enforcement: Enforcement | null
  basis: ReplayBasis
  onAppended: (() => void) | undefined
}

/** The record a keyed call would append before it is rated, which a stored row is replayed against. */
export function unratedRequest(
  shape: Omit<Parameters<typeof buildAppendInput>[0], 'rating' | 'markup'>,
  basis: ReplayBasis,
  key: string
): NewUsageRecord {
  return requestRecord(
    buildAppendInput({
      ...shape,
      rating: unratedFor(shape.normalized, basis),
      markup: NEUTRAL_MARKUP
    }),
    key
  )
}

/** The record a call would append, shaped as the ledger stores it. */
export function requestRecord(input: LedgerAppendInput, key: string): NewUsageRecord {
  return { ...input, idempotencyKey: key, totalTokens: sumTokenCounts(input) }
}

/**
 * Settle an enforced call whose ledger append threw: replay the row of the attempt that won the key, or undo what
 * this attempt charged, or leave the charge where it is when it cannot be told whether the row was written.
 */
export async function afterFailedAppend(
  deps: FailedWriteDeps,
  error: unknown,
  call: FailedAppend
): Promise<RecordOutcome> {
  const { ledger, effects, logger } = deps
  const { key, callKey, appendInput, enforcement, basis } = call
  const conflict = isIdempotencyConflict(error)
  const row = await rowAfterFailure(() =>
    ledger.findByIdempotencyKey(appendInput.tenantId, callKey)
  )
  if (row === undefined) throw error // the ledger cannot say whether the row exists: the charge stays, unguessed
  // A row after an error other than the key conflict is this attempt's own, written before the error reached it, when
  // it is the same payer's and carries this attempt's instant: its charge stays, and a retry with the key replays the row.
  const committed =
    row !== null &&
    !conflict &&
    sameScope(row.scope, appendInput.scope) &&
    row.occurredAt.getTime() === appendInput.occurredAt.getTime()
  if (committed) call.onAppended?.()
  // A keyed call keeps its wallet debit, which a retry replays, only when the row found is the same call shape and
  // so holds the debit both share; for any other row the debit was this attempt's own.
  const ownDebit =
    key === undefined || (row !== null && !effects.sharesDebit(row, appendInput.scope))
  // The budget references this attempt took are committed when the row found is this same call, and dropped otherwise.
  const sameCall =
    row !== null &&
    effects.sameCall(row, {
      kind: 'record',
      scope: appendInput.scope,
      feature: appendInput.feature,
      billedCostNanoUsd: appendInput.billedCostNanoUsd,
      ...(basis.occurredAtSupplied ? { occurredAt: appendInput.occurredAt } : {})
    })
  if (enforcement !== null) {
    if (sameCall) await effects.commitBudget(enforcement)
    if (!committed) await effects.withdraw(enforcement, ownDebit, !sameCall)
  }
  if (row === null || !conflict) throw error
  if (isOrphanClaim(row)) throw lateAppend(logger, row)
  return {
    record: replayOf(row, requestRecord(appendInput, row.idempotencyKey), basis),
    replayed: true
  }
}

/**
 * Undo what a hold attempt reserved when its pending append threw, deciding from the row the ledger holds for the key:
 * nothing when the ledger cannot say, the append committed (the row is the same payer's and carries this attempt's instant) or the
 * row shares the reservation (it holds the budget movement and the debit both), the budget alone when a keyed retry will replay
 * the debit, and both otherwise.
 */
export async function settleFailedHold(
  deps: FailedWriteDeps,
  error: unknown,
  held: {
    context: MeteringContext
    delta: EffectDelta
    ledgerKey: string
    occurredAt: Date
    attempt: string
  }
): Promise<void> {
  const { ledger, effects, logger } = deps
  const { context, delta, ledgerKey, occurredAt, attempt } = held
  const row = await rowAfterFailure(() => ledger.findByIdempotencyKey(context.tenantId, ledgerKey))
  if (row === undefined) return
  // The budget references this attempt took are committed when the row found is this same call, and dropped otherwise.
  const sameCall =
    row !== null &&
    effects.sameCall(row, {
      kind: 'hold',
      scope: context.scope,
      feature: context.feature,
      billedCostNanoUsd: delta.billedNanoUsd
    })
  if (sameCall) await effects.commitHoldBudget(context, delta, ledgerKey, attempt, occurredAt)
  if (row !== null && isOrphanClaim(row) && isIdempotencyConflict(error)) lateAppend(logger, row)
  if (
    row !== null &&
    !isIdempotencyConflict(error) &&
    sameScope(row.scope, context.scope) &&
    row.occurredAt.getTime() === occurredAt.getTime()
  )
    return
  const ownDebit =
    context.idempotencyKey === undefined ||
    (row !== null && !effects.sharesHoldDebit(row, context.scope))
  await effects.compensateHold(context, delta, ledgerKey, attempt, occurredAt, ownDebit, !sameCall)
}
