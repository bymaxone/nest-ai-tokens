/**
 * @fileoverview Plain data builders of the MeteringService specs: a context, a normalized usage and an estimate, with no value import of package code.
 * @layer test
 */

import type { AiTokensErrorResponse, NormalizedUsage } from '../../src/shared'
import type { AiTokensException } from '../../src/server/errors'
import type { HoldEstimate, MeteringContext } from '../../src/server/interfaces'

/** Read the typed error code from a thrown `AiTokensException`. */
export function codeOf(error: unknown): string {
  return ((error as AiTokensException).getResponse() as AiTokensErrorResponse).error.code
}

/** A representative metering context; `over` replaces any field. */
export function context(over: Partial<MeteringContext> = {}): MeteringContext {
  return { tenantId: 'tenant-1', scope: { type: 'user', id: 'u1' }, feature: 'chat.reply', ...over }
}

/** Build a complete `NormalizedUsage` for already-normalized inputs. */
export function normalized(over: Partial<NormalizedUsage> = {}): NormalizedUsage {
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
    ...over
  }
}

/** The variant-A estimate for a 1000-in / 500-out gpt-5 chat call. */
export const ESTIMATE_A: HoldEstimate = {
  provider: 'openai',
  model: 'gpt-5',
  operation: 'chat',
  inputTokens: 1000,
  maxOutputTokens: 500
}
