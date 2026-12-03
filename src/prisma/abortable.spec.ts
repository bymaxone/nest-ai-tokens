/**
 * @fileoverview Unit tests of the wait that ends when a signal aborts: it settles with the call, fails with it, never starts the call for a
 * signal that was aborted before, rejects with the signal's reason at an abort that comes while the call is pending, and leaves no listener
 * on the signal on any of those paths.
 * @layer prisma
 */

import { untilAborted } from './abortable'

/** A signal whose listeners are counted, so a test can say how many are left on it. */
function counted(): { controller: AbortController; live: () => number } {
  const controller = new AbortController()
  let live = 0
  const add = controller.signal.addEventListener.bind(controller.signal)
  const remove = controller.signal.removeEventListener.bind(controller.signal)
  jest
    .spyOn(controller.signal, 'addEventListener')
    .mockImplementation((...args: Parameters<typeof add>) => {
      if (args[0] === 'abort') live += 1
      add(...args)
    })
  jest
    .spyOn(controller.signal, 'removeEventListener')
    .mockImplementation((...args: Parameters<typeof remove>) => {
      if (args[0] === 'abort') live -= 1
      remove(...args)
    })
  return { controller, live: () => live }
}

/** The tick on which a settled call's finally block has run. */
async function settled(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

describe('untilAborted', () => {
  /** With no signal, or a signal that never aborts, the result of the call is the result of the wait. */
  it('settles with the call when the signal does not abort', async () => {
    await expect(untilAborted(() => Promise.resolve(7))).resolves.toBe(7)
    await expect(
      untilAborted(() => Promise.resolve(8), new AbortController().signal)
    ).resolves.toBe(8)
  })

  /** A failing call fails the wait with the same error. */
  it('fails with the error of the call', async () => {
    const failure = new Error('driver')
    await expect(
      untilAborted(() => Promise.reject(failure), new AbortController().signal)
    ).rejects.toBe(failure)
  })

  /** A signal aborted before the start never sends the call, and no listener is added for it. */
  it('does not run the call for a signal that was already aborted', async () => {
    const run = jest.fn(() => Promise.resolve(1))
    const { controller, live } = counted()
    const reason = new Error('before')
    controller.abort(reason)
    await expect(untilAborted(run, controller.signal)).rejects.toBe(reason)
    expect(run).not.toHaveBeenCalled()
    expect(live()).toBe(0)
  })

  /** An abort that comes while the call is pending ends the wait at once with the signal's reason, though the call never answers. */
  it('rejects with the reason of the signal at an abort that comes while the call is pending', async () => {
    const { controller, live } = counted()
    const reason = new Error('after')
    const waiting = untilAborted(() => new Promise<number>(() => undefined), controller.signal)
    expect(live()).toBe(1)
    controller.abort(reason)
    await expect(waiting).rejects.toBe(reason)
    expect(live()).toBe(0)
  })

  /** When the call wins, by a result or by a failure, the listener goes with it, so a signal that lives long gathers none. */
  it('leaves no listener on the signal when the call wins', async () => {
    const { controller, live } = counted()
    await untilAborted(() => Promise.resolve(1), controller.signal)
    await settled()
    expect(live()).toBe(0)
    await untilAborted(() => Promise.reject(new Error('x')), controller.signal).catch(
      () => undefined
    )
    await settled()
    expect(live()).toBe(0)
  })

  /** An abort that comes after the call settled changes nothing. */
  it('ignores an abort that comes after the call settled', async () => {
    const { controller } = counted()
    const waiting = untilAborted(() => Promise.resolve(5), controller.signal)
    await expect(waiting).resolves.toBe(5)
    controller.abort()
    await expect(waiting).resolves.toBe(5)
  })
})
