/**
 * @fileoverview The no-op event hooks used until the dispatcher is wired.
 * @layer server
 */

import { NOOP_EVENT_HOOKS } from './metering-hooks'

describe('NOOP_EVENT_HOOKS', () => {
  /** Every hook answers a promise that resolves with nothing, and a fresh one on each call. */
  it('answers a resolved promise with no value from each hook', async () => {
    const results = [
      NOOP_EVENT_HOOKS.usageRecorded({} as never),
      NOOP_EVENT_HOOKS.priceMissing({} as never),
      NOOP_EVENT_HOOKS.holdReleased({} as never, 'r', false),
      NOOP_EVENT_HOOKS.usageReversed({} as never, 'id', 'r'),
      NOOP_EVENT_HOOKS.settleFailed('t', {} as never, {} as never),
      NOOP_EVENT_HOOKS.audit('a', {})
    ]
    for (const result of results) {
      expect(result).toBeInstanceOf(Promise)
      await expect(result).resolves.toBeUndefined()
    }
    expect(NOOP_EVENT_HOOKS.audit('a', {})).not.toBe(NOOP_EVENT_HOOKS.audit('a', {}))
  })
})
