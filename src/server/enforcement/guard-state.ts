/**
 * @fileoverview The store through which `BudgetGuard` hands its result to `MeteringInterceptor`. The interceptor reads this store
 * and nothing else: a field of a handler argument is not a source of billing state.
 *
 * An entry is keyed by an object Nest creates for one invocation, and then by the handler. Over HTTP that object is the request,
 * since Nest gives the guard and the interceptor two argument arrays there. On every other transport (RPC, WebSocket, GraphQL)
 * both receive the same argument array, which is the key: the first argument is a payload, a socket shared by many messages, or a
 * GraphQL parent that may be absent.
 * @layer server
 */

import type { ExecutionContext } from '@nestjs/common'
import type { RequestAiTokens } from './budget.guard'

const states = new WeakMap<object, WeakMap<object, RequestAiTokens>>()

/** The object that stands for this invocation (see the file overview). */
function invocationOf(context: ExecutionContext): object {
  return context.getType() === 'http'
    ? context.switchToHttp().getRequest<object>()
    : context.getArgs()
}

/**
 * Keep the guard's result for the interceptor of the same invocation and handler.
 *
 * @param context The guard's execution context.
 * @param state What the guard resolved and, when it placed one, the hold.
 */
export function keepGuardState(context: ExecutionContext, state: RequestAiTokens): void {
  const key = invocationOf(context)
  const byHandler = states.get(key) ?? new WeakMap<object, RequestAiTokens>()
  byHandler.set(context.getHandler(), state)
  states.set(key, byHandler)
}

/**
 * What the guard kept for this invocation and handler.
 *
 * @param context The interceptor's execution context.
 * @returns The guard's result, or `undefined` when no guard ran.
 */
export function guardStateOf(context: ExecutionContext): RequestAiTokens | undefined {
  return states.get(invocationOf(context))?.get(context.getHandler())
}
