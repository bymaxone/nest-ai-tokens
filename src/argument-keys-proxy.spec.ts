/**
 * @fileoverview The keys of an argument whose prototype chain holds a Proxy: the list of its keys refuses it, naming the argument, before any
 * trap of the Proxy runs.
 * @layer server
 */

import { AiTokensException } from './server/errors'
import { keysOf } from './server/utils/argument-guards'

/** The first `AiTokensException` reason a call raises, or `undefined` when it returns. */
function refusal(run: () => unknown): string | undefined {
  try {
    run()
  } catch (error) {
    if (!(error instanceof AiTokensException)) throw error
    return (error.getResponse() as { error: { details?: { reason?: string } } }).error.details
      ?.reason
  }
  return undefined
}

describe('the keys of an object with a Proxy up its chain', () => {
  /**
   * An object whose prototype is a Proxy is refused as unreadable, and neither the `ownKeys` nor the `getPrototypeOf` trap of the Proxy runs:
   * the host's code never answers a question the library puts.
   */
  it('refuses it before any trap of the Proxy runs, naming the object', () => {
    const calls: string[] = []
    const proxy = new Proxy(
      { a: 1 },
      {
        ownKeys: (target) => {
          calls.push('ownKeys')
          return Reflect.ownKeys(target)
        },
        getPrototypeOf: (target) => {
          calls.push('getPrototypeOf')
          return Reflect.getPrototypeOf(target)
        }
      }
    )
    expect(refusal(() => keysOf(Object.create(proxy) as object, 'input'))).toBe(
      'input could not be read'
    )
    expect(calls).toEqual([])
  })
})
