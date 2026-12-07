/**
 * @fileoverview Completes a hand-made HTTP execution context. A spec that puts `aiTokens` on its request stands for a guard that has
 * already run, so that state is kept where the interceptor reads it.
 * @layer test
 */

import type { ExecutionContext } from '@nestjs/common'
import type { RequestAiTokens } from '../../src/server/enforcement/budget.guard'
import { keepGuardState } from '../../src/server/enforcement/guard-state'

/** The context `parts` describes, typed `http`, with its request as the first argument. */
export function asHttp(parts: object): ExecutionContext {
  const mock = parts as unknown as ExecutionContext
  const request = (): unknown => mock.switchToHttp().getRequest<unknown>()
  const context = {
    ...parts,
    getType: () => 'http',
    getArgByIndex: (index: number) => (index === 0 ? request() : undefined)
  } as unknown as ExecutionContext
  const given = request()
  if (typeof given === 'object' && given !== null && Object.hasOwn(given, 'aiTokens')) {
    const state = (given as { aiTokens?: unknown }).aiTokens
    if (typeof state === 'object' && state !== null) {
      keepGuardState(context, state as RequestAiTokens)
    }
  }
  return context
}
