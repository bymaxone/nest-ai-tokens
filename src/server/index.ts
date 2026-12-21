/**
 * @fileoverview Public barrel for the main `.` (server) subpath — the NestJS
 * dynamic module, services, presets, ports, DI tokens, and errors. Re-exports the
 * full `./shared` surface so server consumers use a single import; `./shared`
 * exists for frontends/workers/edge code that must stay NestJS-free (§3.3).
 * @layer server
 */

export { BymaxAiTokensModule } from './bymax-ai-tokens.module'
export { BYMAX_AI_TOKENS_CAPABILITIES } from './capabilities'
export type { AiTokensCapabilityName } from './capabilities'
export * from './bymax-ai-tokens.constants'
export {
  PricingService,
  LedgerService,
  MeteringService,
  WalletService,
  BudgetService,
  UsageReportService
} from './services'
export type {
  ResolveRateInput,
  LedgerAppendInput,
  RecordInput,
  EstimateCostInput,
  WalletServiceOptions,
  WalletBalance,
  GrantInput,
  DebitInput,
  RefundInput,
  AdjustInput,
  BudgetServiceOptions,
  UpsertBudgetInput,
  UsageReportOptions,
  SummarizeInput,
  ReportExportFormat
} from './services'
export { scopeToWalletRef } from './utils/scope-wallet'
// Exported for the `./admin` subpath; not part of the supported API. The tag is not written on this line: the published-surface gate reads it as a name.
export { settled } from './utils/host-settled'
// Exported for the `./admin` budget reads, which show a budget's current window as the guard sees it; not part of the supported API.
export { resetsAtFor, windowStartFor } from './utils/window-anchor'
export { buildStatus } from './services/budget-math'
/**
 * The options after the module validated them and filled every default, as read from the
 * `BYMAX_AI_TOKENS_OPTIONS` token. A read-only contract: a host injects it to inspect the
 * running configuration and must never mutate it.
 */
export type { ResolvedAiTokensOptions } from './config'
export { toJsonSafe } from './utils/to-json-safe'
export type { JsonSafe } from './utils/to-json-safe'
export type { ChainFork, ChainVerification } from './utils/hash-chain'
export { StreamUsageCollector } from './streaming/stream-usage-collector'
export type { StreamUsageCollectorOptions } from './streaming/stream-usage-collector'
export { providerPresets } from './config/provider-presets'
export {
  BudgetGuard,
  MeteringInterceptor,
  Meter,
  RequireBudget,
  AiFeature,
  METER_METADATA,
  REQUIRE_BUDGET_METADATA,
  AI_FEATURE_METADATA
} from './enforcement'
export type { RequestAiTokens, MeterConfig, RequireBudgetConfig } from './enforcement'
export * from './errors'
export type * from './interfaces'

// Re-export rule (family precedent): the server entry re-exports every ./shared symbol.
export * from '../shared'
