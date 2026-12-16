/**
 * @fileoverview The audit hook `PricingService` fires, and the no-op hook it uses until the event dispatcher is wired.
 * @layer server
 */

/** The event hooks `PricingService` fires; the module wires them to the dispatcher. */
export interface PricingEventHooks {
  audit(action: string, details: Record<string, unknown>, actor?: string): void | Promise<void>
}

/** Hooks that do nothing: a `PricingService` built without a dispatcher emits nothing. */
export const NOOP_PRICING_HOOKS: PricingEventHooks = {
  audit: (): void => undefined
}
