/**
 * @fileoverview The injection token under which the module exports the event dispatcher to the classes a host references by name
 * (`BudgetGuard`, `MeteringInterceptor`). Nest builds those in the host module, which sees only what this module exports. Internal:
 * not part of the public barrel, and the dispatcher class itself stays unexported.
 * @layer server
 */

/** The dispatcher as the host module resolves it. */
export const EVENT_DISPATCHER = Symbol('BYMAX_AI_TOKENS_EVENT_DISPATCHER')
