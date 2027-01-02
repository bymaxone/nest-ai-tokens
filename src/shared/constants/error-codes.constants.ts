/**
 * @fileoverview The exhaustive catalog of error codes the library raises. Keys
 * and values are identical strings so `keyof typeof AI_TOKENS_ERROR_CODES` is the
 * canonical code union that the message/status maps (server layer) are typed
 * against — the compiler then enforces exhaustive coverage (see spec §16).
 * @layer shared
 */

/** Every error code the library can raise, mapped to itself for value access. */
export const AI_TOKENS_ERROR_CODES = {
  /** Reserved: nothing raises it. Nest resolves the async options before it builds any service. */
  AI_TOKENS_NOT_CONFIGURED: 'AI_TOKENS_NOT_CONFIGURED',
  AI_TOKENS_INVALID_CONFIG: 'AI_TOKENS_INVALID_CONFIG',
  AI_TOKENS_UNKNOWN_PROVIDER: 'AI_TOKENS_UNKNOWN_PROVIDER',
  AI_TOKENS_USAGE_MALFORMED: 'AI_TOKENS_USAGE_MALFORMED',
  AI_TOKENS_PRICE_NOT_FOUND: 'AI_TOKENS_PRICE_NOT_FOUND',
  AI_TOKENS_FX_REQUIRED: 'AI_TOKENS_FX_REQUIRED',
  AI_TOKENS_BUDGET_EXCEEDED: 'AI_TOKENS_BUDGET_EXCEEDED',
  AI_TOKENS_QUOTA_EXCEEDED: 'AI_TOKENS_QUOTA_EXCEEDED',
  AI_TOKENS_INSUFFICIENT_CREDITS: 'AI_TOKENS_INSUFFICIENT_CREDITS',
  AI_TOKENS_HOLD_NOT_FOUND: 'AI_TOKENS_HOLD_NOT_FOUND',
  AI_TOKENS_HOLD_EXPIRED: 'AI_TOKENS_HOLD_EXPIRED',
  AI_TOKENS_HOLD_ALREADY_SETTLED: 'AI_TOKENS_HOLD_ALREADY_SETTLED',
  AI_TOKENS_IDEMPOTENCY_CONFLICT: 'AI_TOKENS_IDEMPOTENCY_CONFLICT',
  AI_TOKENS_STREAM_USAGE_MISSING: 'AI_TOKENS_STREAM_USAGE_MISSING',
  AI_TOKENS_STORE_ERROR: 'AI_TOKENS_STORE_ERROR',
  AI_TOKENS_STORE_UNAVAILABLE: 'AI_TOKENS_STORE_UNAVAILABLE',
  /** A query argument of an admin read is malformed. */
  AI_TOKENS_INVALID_QUERY: 'AI_TOKENS_INVALID_QUERY',
  /** A page size or range of an admin read is above the allowed limit. */
  AI_TOKENS_LIMIT_EXCEEDED: 'AI_TOKENS_LIMIT_EXCEEDED',
  /** The configured store cannot serve an admin read. */
  AI_TOKENS_NOT_SUPPORTED: 'AI_TOKENS_NOT_SUPPORTED',
  /** An admin read needs a feature the module has switched off. */
  AI_TOKENS_FEATURE_DISABLED: 'AI_TOKENS_FEATURE_DISABLED',
  /** An admin instance already holds as many exports as `maxConcurrentExports` allows; the call can be retried. */
  AI_TOKENS_EXPORT_BUSY: 'AI_TOKENS_EXPORT_BUSY',
  /** A budget is managed by another manager than the one the call acts as; nothing was written. */
  AI_TOKENS_BUDGET_MANAGED: 'AI_TOKENS_BUDGET_MANAGED'
} as const

/** A library error code. */
export type AiTokensErrorCode = keyof typeof AI_TOKENS_ERROR_CODES
