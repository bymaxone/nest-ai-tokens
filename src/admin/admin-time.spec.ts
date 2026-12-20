/**
 * @fileoverview The bound on an admin read: the result of work that finishes in time, the timeout, the caller's abort, the signal the work
 * is handed, the cleared timer and the failure that arrives after the bound.
 * @layer test
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { withBound } from './admin-time'

/** The reason of the unavailable error a promise rejects with. */
async function reasonOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(AiTokensException)
    const body = (error as AiTokensException).getResponse() as {
      error: { code: string; details: { reason: string } }
    }
    expect(body.error.code).toBe('AI_TOKENS_STORE_UNAVAILABLE')
    return body.error.details.reason
  }
  throw new Error('expected a refusal')
}

/** A promise settled from outside. */
function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Work that rejects with `reason`, whatever it is. */
function rejecting(reason: unknown): () => Promise<never> {
  return jest.fn<Promise<never>, []>().mockRejectedValue(reason)
}

describe('withBound', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  /** Work that finishes first gives its value and leaves no timer behind. */
  it('returns the value and clears the timer', async () => {
    await expect(withBound(() => Promise.resolve('ok'), 1000)).resolves.toBe('ok')
    expect(jest.getTimerCount()).toBe(0)
  })

  /** Work that rejects first gives its own error and leaves no timer behind. */
  it('passes on the error of the work and clears the timer', async () => {
    const failure = new Error('store down')
    await expect(withBound(() => Promise.reject(failure), 1000)).rejects.toBe(failure)
    expect(jest.getTimerCount()).toBe(0)
  })

  /** A rejection with something that is not an Error reaches the caller as an Error, and so does a revoked proxy. */
  it('turns a rejection that is not an Error into an Error', async () => {
    const plain: unknown = 'plain text'
    await expect(withBound(rejecting(plain), 1000)).rejects.toEqual(new Error('failed'))
    const { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    const revoked: unknown = proxy
    await expect(withBound(rejecting(revoked), 1000)).rejects.toEqual(new Error('failed'))
  })

  /** Work that throws before it returns a promise is the same as work that rejects. */
  it('treats a synchronous throw as a rejection', async () => {
    const failure = new Error('sync')
    await expect(
      withBound(() => {
        throw failure
      }, 1000)
    ).rejects.toBe(failure)
  })

  /** Work still running at the bound is a timeout, and the work is told through its signal. */
  it('times out at the bound and aborts the signal of the work', async () => {
    const gate = deferred<string>()
    let seen: AbortSignal | undefined
    const result = reasonOf(
      withBound((signal) => {
        seen = signal
        return gate.promise
      }, 1000)
    )
    await jest.advanceTimersByTimeAsync(999)
    expect(seen?.aborted).toBe(false)
    await jest.advanceTimersByTimeAsync(1)
    await expect(result).resolves.toBe('timeout')
    expect(seen?.aborted).toBe(true)
    expect(jest.getTimerCount()).toBe(0)
  })

  /** A failure that arrives after the bound is absorbed and neither changes the result nor goes unhandled. */
  it('absorbs a rejection that comes after the bound', async () => {
    const gate = deferred<string>()
    const unhandled = jest.fn()
    process.on('unhandledRejection', unhandled)
    const result = reasonOf(withBound(() => gate.promise, 10))
    await jest.advanceTimersByTimeAsync(10)
    await expect(result).resolves.toBe('timeout')
    gate.reject(new Error('late'))
    await jest.advanceTimersByTimeAsync(0)
    await Promise.resolve()
    process.off('unhandledRejection', unhandled)
    expect(unhandled).not.toHaveBeenCalled()
  })

  /** A late value after the bound changes nothing either. */
  it('ignores a value that comes after the bound', async () => {
    const gate = deferred<string>()
    const result = reasonOf(withBound(() => gate.promise, 10))
    await jest.advanceTimersByTimeAsync(10)
    await expect(result).resolves.toBe('timeout')
    gate.resolve('late')
    await jest.advanceTimersByTimeAsync(0)
  })

  /** The caller's abort ends the wait, tells the work, and removes the listener. */
  it('ends on the abort of the caller and removes its listener', async () => {
    const gate = deferred<string>()
    const caller = new AbortController()
    const remove = jest.spyOn(caller.signal, 'removeEventListener')
    let seen: AbortSignal | undefined
    const result = reasonOf(
      withBound(
        (signal) => {
          seen = signal
          return gate.promise
        },
        1000,
        caller.signal
      )
    )
    caller.abort()
    await expect(result).resolves.toBe('aborted')
    expect(seen?.aborted).toBe(true)
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    expect(jest.getTimerCount()).toBe(0)
  })

  /** A signal that was aborted before the read began refuses it without calling the work. */
  it('refuses at once on a signal that is already aborted', async () => {
    const work = jest.fn(() => Promise.resolve('x'))
    const caller = new AbortController()
    caller.abort()
    await expect(reasonOf(withBound(work, 1000, caller.signal))).resolves.toBe('aborted')
    expect(work).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
  })

  /** The caller's listener is removed when the work finishes first, so a long-lived signal collects none. */
  it('removes the listener of the caller when the work finishes first', async () => {
    const caller = new AbortController()
    const remove = jest.spyOn(caller.signal, 'removeEventListener')
    await withBound(() => Promise.resolve(1), 1000, caller.signal)
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  /** A bound above the largest timer delay is lowered to it, so the timer waits and does not fire at once. */
  it('lowers a bound above the largest timer delay', async () => {
    const gate = deferred<string>()
    const set = jest.spyOn(globalThis, 'setTimeout')
    const result = withBound(() => gate.promise, 2 ** 40)
    expect(set).toHaveBeenLastCalledWith(expect.any(Function), 2 ** 31 - 1)
    await jest.advanceTimersByTimeAsync(1000)
    gate.resolve('late enough')
    await expect(result).resolves.toBe('late enough')
    set.mockRestore()
  })
})
