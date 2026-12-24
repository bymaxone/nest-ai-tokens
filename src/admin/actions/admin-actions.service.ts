/**
 * @fileoverview The admin actions service: thin, validated wrappers over the mutating services of the library. It adds no money logic;
 * every action parses its parameters, calls one existing method with the `actor` it was given, and returns a JSON-safe view. It has no
 * controller and no guard: the host mounts it behind its own authorization.
 * @layer admin
 */

import { Inject, Injectable, Optional } from '@nestjs/common'
import { BYMAX_AI_TOKENS_OPTIONS, WalletService } from '@bymax-one/nest-ai-tokens'
import type { ResolvedAiTokensOptions } from '@bymax-one/nest-ai-tokens'
import type { ResolvedAdminOptions } from '../admin-options'
import { BYMAX_AI_TOKENS_ADMIN_OPTIONS } from '../admin.constants'
import type { WalletEntryView } from '../admin-views.types'
import { adjustBalance, grantCredits } from './admin-actions-wallet'
import type { WalletActionContext } from './admin-actions-wallet'

/** Validated writes of the admin plane. The `actor` of every action is trusted input: read it from the verified session, never from a request body. */
@Injectable()
export class AiTokensAdminActionsService {
  private readonly wallet: WalletActionContext

  constructor(
    @Inject(BYMAX_AI_TOKENS_OPTIONS) options: ResolvedAiTokensOptions,
    @Inject(BYMAX_AI_TOKENS_ADMIN_OPTIONS) admin: ResolvedAdminOptions,
    @Optional() @Inject(WalletService) wallets: WalletService | null
  ) {
    this.wallet = {
      wallets: wallets ?? null,
      options: options.wallets,
      creditDecimals: admin.creditDecimals
    }
  }

  /**
   * Grant credits to a wallet, creating it on the first grant. A replay (the same key for the same wallet, with the same amount, priority,
   * expiry and reason; the actor and the effective date are not compared) returns the stored entry and records no second audit event. The same key under a grant and an adjustment is
   * `AI_TOKENS_IDEMPOTENCY_CONFLICT`. A key that starts with `activate:`, `expiry:`, `hold:`, `hold-rollback:`, `record:`, `record-rollback:`,
   * `capture:`, `release:` or `reverse:` is refused. A retry of a grant whose `expiresAt` has since passed is refused with
   * `AI_TOKENS_INVALID_QUERY` naming `expiresAt`: it writes nothing, and the first grant stands.
   *
   * @param params A `GrantCreditsParams`, checked in full.
   * @returns The grant entry.
   * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED`, `AI_TOKENS_INVALID_QUERY` or the service's code for a refusal that depends on stored state.
   */
  grantCredits(params: unknown): Promise<WalletEntryView> {
    return grantCredits(this.wallet, params)
  }

  /**
   * Correct a balance by a signed amount. A debit is not limited by the balance or the overdraft and can leave the balance negative; one on a wallet that does not exist is refused with `AI_TOKENS_INSUFFICIENT_CREDITS`.
   *
   * @param params An `AdjustBalanceParams`, checked in full.
   * @returns The adjustment entry.
   * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED`, `AI_TOKENS_INVALID_QUERY` or the service's code for a refusal that depends on stored state.
   */
  adjustBalance(params: unknown): Promise<WalletEntryView> {
    return adjustBalance(this.wallet, params)
  }
}
