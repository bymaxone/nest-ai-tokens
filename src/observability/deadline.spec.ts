/**
 * @fileoverview The bound on a store read: the result when it comes in time, a rejection at the deadline or when the caller's signal
 * aborts, the signal handed to the call, and no timer or listener left behind.
 * @layer test
 */

import { withDeadline } from './deadline'

describe('withDeadline', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  /** A call that answers in time settles with its result and leaves no timer. */
  it('resolves with the result and clears the timer', async () => {
    await expect(withDeadline(() => Promise.resolve(7), 1000)).resolves.toBe(7)
    expect(jest.getTimerCount()).toBe(0)
  })

  /** At the bound the wait rejects with the deadline error and the call's signal is aborted. */
  it('rejects with the deadline error at the bound and aborts the signal it handed out', async () => {
    let seen: AbortSignal | undefined
    const result = withDeadline((signal) => {
      seen = signal
      return new Promise<number>(() => undefined)
    }, 1000)
    const outcome = expect(result).rejects.toThrow(new Error('deadline'))
    expect(seen?.aborted).toBe(false)
    jest.advanceTimersByTime(999)
    expect(seen?.aborted).toBe(false)
    jest.advanceTimersByTime(1)
    await outcome
    expect(seen?.aborted).toBe(true)
    expect(jest.getTimerCount()).toBe(0)
  })

  /** The caller's signal ends the wait before the bound, and its listener is removed afterwards. */
  it('rejects when the parent signal aborts and removes its listener', async () => {
    const parent = new AbortController()
    const add = jest.spyOn(parent.signal, 'addEventListener')
    const remove = jest.spyOn(parent.signal, 'removeEventListener')
    const result = withDeadline(() => new Promise<number>(() => undefined), 60_000, parent.signal)
    const outcome = expect(result).rejects.toThrow(new Error('deadline'))
    expect(add).toHaveBeenCalledWith('abort', expect.any(Function), { once: true })
    parent.abort()
    await outcome
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]?.[1])
    expect(jest.getTimerCount()).toBe(0)
  })

  /** A parent that is already aborted ends the wait at once, with no time passing. */
  it('rejects at once for a parent that is already aborted', async () => {
    const parent = new AbortController()
    parent.abort()
    await expect(
      withDeadline(() => new Promise<number>(() => undefined), 60_000, parent.signal)
    ).rejects.toThrow(new Error('deadline'))
  })

  /** A parent that is not aborted does not end the wait. */
  it('keeps waiting for a parent that has not aborted', async () => {
    const parent = new AbortController()
    await expect(withDeadline(() => Promise.resolve('ok'), 1000, parent.signal)).resolves.toBe('ok')
  })

  /** A call that finishes removes the parent listener it added. */
  it('removes the parent listener when the call finishes', async () => {
    const parent = new AbortController()
    const add = jest.spyOn(parent.signal, 'addEventListener')
    const remove = jest.spyOn(parent.signal, 'removeEventListener')
    await withDeadline(() => Promise.resolve(1), 1000, parent.signal)
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]?.[1])
  })

  /** A call that finishes, or whose bound is reached, removes the listener it added to its own signal, so nothing keeps the wait reachable. */
  it('removes the listener on its own signal when the call finishes or the bound is reached', async () => {
    const remove = jest.spyOn(AbortSignal.prototype, 'removeEventListener')
    await withDeadline(() => Promise.resolve(1), 1000)
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    remove.mockClear()
    const late = expect(
      withDeadline(() => new Promise<number>(() => undefined), 1000)
    ).rejects.toThrow(new Error('deadline'))
    jest.advanceTimersByTime(1000)
    await late
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    remove.mockRestore()
  })

  /** A failure of the call is passed on as it is when it is an error, and as a plain error otherwise. */
  it('rejects with the error of the call, or a plain error for a value that is not one', async () => {
    const boom = new Error('boom')
    await expect(withDeadline(() => Promise.reject(boom), 1000)).rejects.toBe(boom)
    const notAnError = 'text' as unknown as Error
    await expect(withDeadline(() => Promise.reject(notAnError), 1000)).rejects.toThrow(
      new Error('failed')
    )
    expect(jest.getTimerCount()).toBe(0)
  })

  /** A call that throws before it returns a promise is a failure of the wait, not of the caller. */
  it('turns a synchronous throw into a rejection', async () => {
    await expect(
      withDeadline(() => {
        throw new Error('sync')
      }, 1000)
    ).rejects.toThrow('sync')
  })
})
