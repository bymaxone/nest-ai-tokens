/**
 * @fileoverview The wallet actions of the admin plane: a grant and a manual adjustment. Each parses its parameters in full before it
 * calls the wallet service once; the service writes the entry and emits the one `ai_tokens.audit` event, so this layer holds no money
 * logic and records nothing of its own.
 * @layer admin
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type {
  GrantInput,
  ResolvedAiTokensOptions,
  WalletEntry,
  WalletRef,
  WalletService
} from '@bymax-one/nest-ai-tokens'
import { entryView } from '../admin-wallet-views'
import type { WalletEntryView } from '../admin-views.types'
import { invalid, owner, readParams, text } from '../admin-validation'
import {
  actor,
  idempotencyKey,
  money,
  optionalInstant,
  optionalPriority,
  reason
} from './admin-action-input'

/** What a wallet action needs of the module. */
export interface WalletActionContext {
  /** The wallet service, or `null` when the module runs without wallets. */
  readonly wallets: WalletService | null
  readonly options: ResolvedAiTokensOptions['wallets']
  /** The fractional digits of the credit figures of a view. */
  readonly creditDecimals: number
  /** The clock a grant's expiry is judged against; the system clock when absent. */
  readonly now?: () => Date
}

/** The names every wallet action takes. */
const COMMON = ['tenantId', 'owner', 'amount', 'reason', 'idempotencyKey', 'actor'] as const

/** The parameters of a grant, read. */
interface ParsedGrant {
  readonly ref: WalletRef
  readonly input: GrantInput
}

/** The credit rate of a module with wallets, or the refusal of one without. */
function requireRate(context: WalletActionContext): { rate: bigint; wallets: WalletService } {
  const { options, wallets } = context
  if (!options.enabled || wallets === null) {
    throw new AiTokensException('AI_TOKENS_FEATURE_DISABLED', undefined, { feature: 'wallets' })
  }
  return { rate: options.creditRateNanoUsd, wallets }
}

/** The wallet a call is about, and what it is paid for, read from the parameters. */
function target(given: Readonly<Record<string, unknown>>): WalletRef {
  const holder = owner(given.owner)
  return { tenantId: text('tenantId', given.tenantId), ownerType: holder.type, ownerId: holder.id }
}

/** The view of a stored entry; it has no usage, since no record caused it. */
function viewOf(entry: WalletEntry, context: WalletActionContext, rate: bigint): WalletEntryView {
  return entryView({ entry, usage: null }, { rate, decimals: context.creditDecimals })
}

/**
 * The parameters of a grant, all checked.
 *
 * @param context What the action runs in.
 * @param value What the caller gave.
 * @param rate What one credit is worth.
 * @returns The wallet and the input the service takes.
 */
function readGrant(context: WalletActionContext, value: unknown, rate: bigint): ParsedGrant {
  const given = readParams(value, [...COMMON, 'priority', 'effectiveAt', 'expiresAt'])
  const ref = target(given)
  const amount = money('amount', given.amount, rate)
  if (amount <= 0n) throw invalid('amount')
  const effectiveAt = optionalInstant('effectiveAt', given.effectiveAt)
  const expiresAt = optionalInstant('expiresAt', given.expiresAt)
  const priority = optionalPriority(given.priority)
  const now = (context.now ?? ((): Date => new Date()))()
  if (expiresAt !== undefined) {
    if (expiresAt.getTime() <= now.getTime()) throw invalid('expiresAt')
    if (effectiveAt !== undefined && expiresAt.getTime() <= effectiveAt.getTime()) {
      throw invalid('expiresAt')
    }
  }
  return {
    ref,
    input: {
      amountNanoUsd: amount,
      idempotencyKey: idempotencyKey(given.idempotencyKey),
      reason: reason(given.reason),
      actor: actor(given.actor),
      ...(priority === undefined ? {} : { priority }),
      ...(effectiveAt === undefined ? {} : { effectiveAt }),
      ...(expiresAt === undefined ? {} : { expiresAt })
    }
  }
}

/**
 * Grant credits to a wallet. `expiresAt` must be after now, so the retry of a grant that has since expired is refused.
 *
 * @param context What the action runs in.
 * @param value The tenant, the owner, a positive `amount`, the reason, the key, the actor and optionally `priority`, `effectiveAt` and `expiresAt`.
 * @returns The grant entry.
 * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED` without wallets, `AI_TOKENS_INVALID_QUERY` for a parameter the service would refuse on
 * its own, and the service's own code for a refusal that depends on stored state (`AI_TOKENS_IDEMPOTENCY_CONFLICT`).
 */
export async function grantCredits(
  context: WalletActionContext,
  value: unknown
): Promise<WalletEntryView> {
  const { rate, wallets } = requireRate(context)
  const { ref, input } = readGrant(context, value, rate)
  return viewOf(await wallets.grant(ref, input), context, rate)
}

/**
 * Correct a balance by a signed amount. A negative amount is not limited by the balance or the overdraft, so it can leave the balance negative.
 *
 * @param context What the action runs in.
 * @param value The tenant, the owner, a non-zero `amount`, the reason, the key and the actor.
 * @returns The adjustment entry.
 * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED` without wallets, `AI_TOKENS_INVALID_QUERY` for a parameter the service would refuse on
 * its own, and the service's own code for a refusal that depends on stored state.
 */
export async function adjustBalance(
  context: WalletActionContext,
  value: unknown
): Promise<WalletEntryView> {
  const { rate, wallets } = requireRate(context)
  const given = readParams(value, COMMON)
  const ref = target(given)
  const amount = money('amount', given.amount, rate)
  if (amount === 0n) throw invalid('amount')
  const entry = await wallets.adjust(ref, {
    amountNanoUsd: amount,
    idempotencyKey: idempotencyKey(given.idempotencyKey),
    reason: reason(given.reason),
    actor: actor(given.actor)
  })
  return viewOf(entry, context, rate)
}
