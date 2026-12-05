/**
 * @fileoverview The bound on a wait for a host's promise: it says whether the work settled in time, hands on what the work rejected with,
 * and names a rejection that is not an Error.
 * @layer server
 */

import { boundedWait } from './bounded-wait'

describe('boundedWait', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  /** Invariant: work that resolves within the bound is reported as settled. */
  it('resolves true when the work resolves in time', async () => {
    await expect(boundedWait(Promise.resolve('done'), 1_000)).resolves.toBe(true)
  })

  /** Invariant: work that outlasts the bound is reported as not settled, and the late settlement changes nothing. */
  it('resolves false when the time runs out first', async () => {
    jest.useFakeTimers()
    const outcome = boundedWait(new Promise<void>(() => undefined), 50)
    await jest.advanceTimersByTimeAsync(50)
    await expect(outcome).resolves.toBe(false)
  })

  /** Invariant: an Error the work rejects with is handed on as it is. */
  it('rejects with the same Error the work rejected with', async () => {
    const failure = new Error('boom')
    await expect(boundedWait(Promise.reject(failure), 1_000)).rejects.toBe(failure)
  })

  /** Invariant: a rejection that is not an Error reaches the caller as an Error with a message that says the work failed. */
  it('rejects with an Error that says the work failed when the rejection is not an Error', async () => {
    const outcome = await boundedWait(
      jest.fn<Promise<void>, []>().mockRejectedValue('plain text')(),
      1_000
    ).catch((error: unknown) => error)
    expect(outcome).toBeInstanceOf(Error)
    expect((outcome as Error).message).toBe('failed')
  })

  /** Invariant: a rejection of any kind settles the wait within the bound, even one whose type cannot be read. */
  it.each([
    [
      'a revoked Proxy',
      () => {
        const { proxy, revoke } = Proxy.revocable({}, {})
        revoke()
        return proxy
      }
    ],
    [
      'a Proxy whose prototype trap throws',
      () =>
        new Proxy(
          {},
          {
            getPrototypeOf: () => {
              throw new Error('trap')
            }
          }
        )
    ]
  ])('rejects within the bound when the work rejects with %s', async (_label, make) => {
    const outcome = await boundedWait(
      jest.fn<Promise<void>, []>().mockRejectedValue(make())(),
      1_000
    ).catch((error: unknown) => error)
    expect(outcome).toBeInstanceOf(Error)
    expect((outcome as Error).message).toBe('failed')
  })

  /** Invariant: a rejection that comes after the bound, of a value whose type cannot be read, is absorbed and never unhandled. */
  it('absorbs a late rejection with a revoked Proxy', async () => {
    const unhandled = jest.fn()
    process.on('unhandledRejection', unhandled)
    try {
      let rejectLate: (reason: unknown) => void = () => undefined
      const outcome = await boundedWait(
        new Promise<void>((_resolve, reject) => {
          rejectLate = reject
        }),
        10
      )
      expect(outcome).toBe(false)
      const { proxy, revoke } = Proxy.revocable({}, {})
      revoke()
      rejectLate(proxy)
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 30)
      })
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})
