/**
 * @fileoverview The observability tap: extra sinks beside the host's, and one tracer that can never change what an operation returns or throws.
 * @layer server
 */

import type { AiTokensEvent } from '../../shared'
import type { IEventSink, IOperationTracer } from '../interfaces'
import { ObservabilityTap } from './observability-tap'

/** A tracer that runs the operation and records its name. */
function recordingTracer(seen: string[]): IOperationTracer {
  return {
    trace: async <T>(operation: string, run: () => Promise<T>): Promise<T> => {
      seen.push(operation)
      return run()
    }
  }
}

describe('ObservabilityTap', () => {
  /** A sink is listed until the function it returned is called, and a second removal changes nothing. */
  it('lists a sink until it is removed', () => {
    const tap = new ObservabilityTap()
    const sink: IEventSink = { deliver: (_event: AiTokensEvent) => Promise.resolve() }
    const remove = tap.addEventSink(sink)
    expect(tap.eventSinks()).toEqual([sink])
    remove()
    remove()
    expect(tap.eventSinks()).toEqual([])
  })

  /** With no tracer the operation runs as it is. */
  it('runs the operation directly without a tracer', async () => {
    const tap = new ObservabilityTap()
    await expect(tap.trace('hold', () => Promise.resolve(7))).resolves.toBe(7)
  })

  /** The tracer wraps the operation under its name and the value passes through. */
  it('runs the operation through the tracer', async () => {
    const seen: string[] = []
    const tap = new ObservabilityTap()
    tap.useTracer(recordingTracer(seen))
    await expect(tap.trace('settle', () => Promise.resolve('x'))).resolves.toBe('x')
    expect(seen).toEqual(['settle'])
  })

  /** The error of the operation reaches the caller as it is, even when the tracer rethrows another one. */
  it('rethrows the operation error and not the tracer error', async () => {
    const original = new Error('operation failed')
    const tap = new ObservabilityTap()
    tap.useTracer({
      trace: async <T>(_operation: string, run: () => Promise<T>): Promise<T> => {
        await run().catch(() => undefined)
        throw new Error('tracer failed')
      }
    })
    await expect(tap.trace('consume', () => Promise.reject(original))).rejects.toBe(original)
  })

  /** A tracer that fails before it runs the operation leaves the operation to run once, untraced. */
  it('runs the operation once when the tracer fails before running it', async () => {
    const run = jest.fn(() => Promise.resolve(3))
    const tap = new ObservabilityTap()
    tap.useTracer({ trace: () => Promise.reject(new Error('no span')) })
    await expect(tap.trace('hold', run)).resolves.toBe(3)
    expect(run).toHaveBeenCalledTimes(1)
  })

  /** A tracer that throws after the operation succeeded does not change the value. */
  it('returns the value when the tracer fails after the operation', async () => {
    const tap = new ObservabilityTap()
    tap.useTracer({
      trace: async <T>(_operation: string, run: () => Promise<T>): Promise<T> => {
        await run()
        throw new Error('end failed')
      }
    })
    await expect(tap.trace('settle', () => Promise.resolve(9))).resolves.toBe(9)
  })

  /** A tracer that fails while the operation it started is still pending must not start it a second time. */
  it('runs the operation once when the tracer fails while it is still pending', async () => {
    const run = jest.fn(
      () =>
        new Promise<number>((resolve) => {
          setTimeout(() => {
            resolve(5)
          }, 5)
        })
    )
    const tap = new ObservabilityTap()
    tap.useTracer({
      trace: <T>(_operation: string, start: () => Promise<T>): Promise<T> => {
        void start()
        return Promise.reject(new Error('tracer timed out'))
      }
    })
    await expect(tap.trace('hold', run)).resolves.toBe(5)
    expect(run).toHaveBeenCalledTimes(1)
  })

  /** A tracer that keeps the callback, fails, and calls it later must not start an operation the fallback already started. */
  it('runs the operation once when a failed tracer calls the callback late', async () => {
    const run = jest.fn(() => Promise.resolve(8))
    const tap = new ObservabilityTap()
    let kept: (() => Promise<unknown>) | undefined
    tap.useTracer({
      trace: <T>(_operation: string, start: () => Promise<T>): Promise<T> => {
        kept = start
        return Promise.reject(new Error('no span'))
      }
    })
    await expect(tap.trace('settle', run)).resolves.toBe(8)
    await kept?.()
    expect(run).toHaveBeenCalledTimes(1)
  })

  /**
   * A tracer that starts the operation, drops its promise and settles late must not leave a rejection unhandled: the promise has
   * a handler as soon as it exists, not only when it is returned. The promise below reports every handler attached to it; its
   * constructor is changed so that `await` goes through `then` instead of the engine's shortcut for native promises.
   */
  it('attaches a handler to the started promise while the tracer is still pending', async () => {
    let handlers = 0
    const operation = (): Promise<never> => {
      const promise = Promise.reject(new Error('boom'))
      void Object.defineProperty(promise, 'constructor', { value: Object })
      const attach = promise.then.bind(promise)
      void Object.defineProperty(promise, 'then', {
        value: (...given: Parameters<typeof attach>) => {
          handlers += 1
          return attach(...given)
        }
      })
      return promise
    }
    let handledWhilePending = false
    const tap = new ObservabilityTap()
    tap.useTracer({
      trace: async <T>(_operation: string, start: () => Promise<T>): Promise<T> => {
        void start()
        for (let turn = 0; turn < 5; turn += 1) await Promise.resolve()
        handledWhilePending = handlers > 0
        return Promise.reject(new Error('late'))
      }
    })
    await expect(tap.trace('settle', operation)).rejects.toThrow('boom')
    expect(handledWhilePending).toBe(true)
  })

  /** A tracer that throws synchronously before running the operation is contained the same way. */
  it('contains a synchronous tracer throw', async () => {
    const tap = new ObservabilityTap()
    tap.useTracer({
      trace: (): Promise<never> => {
        throw new Error('sync')
      }
    })
    await expect(tap.trace('hold', () => Promise.resolve(1))).resolves.toBe(1)
  })

  /** Setting a tracer replaces the one before it, and removing the replaced one leaves the new one in place. */
  it('replaces the tracer and removes only its own', async () => {
    const first: string[] = []
    const second: string[] = []
    const tap = new ObservabilityTap()
    const removeFirst = tap.useTracer(recordingTracer(first))
    tap.useTracer(recordingTracer(second))
    removeFirst()
    await tap.trace('hold', () => Promise.resolve(0))
    expect(first).toEqual([])
    expect(second).toEqual(['hold'])
  })

  /** Removing the active tracer returns the tap to running operations directly. */
  it('stops tracing after the active tracer is removed', async () => {
    const seen: string[] = []
    const tap = new ObservabilityTap()
    const remove = tap.useTracer(recordingTracer(seen))
    remove()
    await tap.trace('hold', () => Promise.resolve(0))
    expect(seen).toEqual([])
  })
})
