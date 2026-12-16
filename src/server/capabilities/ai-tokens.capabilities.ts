/**
 * @fileoverview What this package says about itself to a host that collects capability
 * contributions: the closed list of names, and the one contributor the module registers.
 *
 * The contract is declared here and not imported, so the published server bundle and its
 * declarations depend on no other package for it. A spec holds these declarations to the real ones.
 * @layer server
 */

import { Inject, Injectable, SetMetadata } from '@nestjs/common'

import { BYMAX_AI_TOKENS_OPTIONS } from '../bymax-ai-tokens.constants'
import type { ResolvedAiTokensOptions } from '../config'

/** The version of this package, which the build writes in. */
declare const __PACKAGE_VERSION__: string

/**
 * Every capability name this package contributes. The list is closed and every name is always
 * reported, switched on or off. `aiTokens` is the first segment this package owns.
 */
export const BYMAX_AI_TOKENS_CAPABILITIES = Object.freeze([
  'aiTokens',
  'aiTokens.wallets',
  'aiTokens.budgets',
  'aiTokens.settlement',
  'aiTokens.hashChain',
  'aiTokens.content',
  'aiTokens.telemetry'
] as const)

/** One name of {@link BYMAX_AI_TOKENS_CAPABILITIES}. */
export type AiTokensCapabilityName = (typeof BYMAX_AI_TOKENS_CAPABILITIES)[number]

/** The metadata key a host reads to find a contributor. */
const CONTRIBUTOR_METADATA = 'bymax-one:capability-contributor'

/** The revision of the contract the contribution is written against. */
const CONTRACT_VERSION = 1

/** The one name a browser client reads to decide what to render: the balance screens. */
const PUBLIC_NAME: AiTokensCapabilityName = 'aiTokens.wallets'

/** One feature a package reports. */
export interface AiTokensCapabilityEntry {
  readonly name: AiTokensCapabilityName
  readonly isEnabled: boolean
  readonly isPublic: boolean
}

/** What one contributor says about itself. */
export interface AiTokensCapabilityContribution {
  readonly contractVersion: typeof CONTRACT_VERSION
  readonly package: string
  readonly version: string
  readonly capabilities: readonly AiTokensCapabilityEntry[]
}

/**
 * Contributes the capabilities of this package. Each flag is read once from the resolved options, so
 * no configuration value, store, rate or identifier can reach the contribution.
 */
@SetMetadata(CONTRIBUTOR_METADATA, BYMAX_AI_TOKENS_CAPABILITIES)
@Injectable()
export class AiTokensCapabilitiesContributor {
  constructor(@Inject(BYMAX_AI_TOKENS_OPTIONS) private readonly options: ResolvedAiTokensOptions) {}

  /**
   * Say what this package provides. It is synchronous and reads booleans only.
   *
   * @returns A frozen contribution that lists every name of the tuple.
   */
  public contributeCapabilities(): AiTokensCapabilityContribution {
    const { wallets, budgets, settlement, ledger, content, telemetry } = this.options
    const enabled: Record<AiTokensCapabilityName, boolean> = {
      aiTokens: true,
      'aiTokens.wallets': wallets.enabled,
      'aiTokens.budgets': budgets.enabled,
      'aiTokens.settlement': settlement.enabled,
      'aiTokens.hashChain': ledger.hashChain,
      'aiTokens.content': content.enabled,
      'aiTokens.telemetry': telemetry.enabled
    }
    return Object.freeze({
      contractVersion: CONTRACT_VERSION,
      package: '@bymax-one/nest-ai-tokens',
      version: __PACKAGE_VERSION__,
      capabilities: Object.freeze(
        BYMAX_AI_TOKENS_CAPABILITIES.map((name) =>
          Object.freeze({ name, isEnabled: enabled[name], isPublic: name === PUBLIC_NAME })
        )
      )
    })
  }
}
