/**
 * @fileoverview The bound on the wait for an event sink: a sink that never settles holds an event, and the request that emitted it, for
 * 5 s at most. One warning without the payload is written, the next sink still gets the event, the abandoned delivery is not cancelled, a
 * rejection of it after the bound reaches nobody as an unhandled rejection, and no timer is left once a sink settles. Each case runs on fake timers.
 * @layer server
 */

import { Logger } from '@nestjs/common'
import type { ModuleRef } from '@nestjs/core'
import type { ResolvedAiTokensOptions } from '../config'
import type { IEventSink } from '../interfaces'
import { LOG_EVENTS } from '../utils/log-events'
import { EventDispatcher, SINK_DELIVERY_BOUND_MS } from './event-dispatcher'
import { ObservabilityTap } from './observability-tap'

/** What a host may reject with, though it is no Error. */
const NOT_AN_ERROR: unknown = 'down'

function dispatcherOver(sink: IEventSink, tapped: IEventSink[] = []): EventDispatcher {
  const tap = new ObservabilityTap()
  for (const each of tapped) tap.addEventSink(each)
  const options = { events: { emitter: false, sink } } as Pick<ResolvedAiTokensOptions, 'events'>
  return new EventDispatcher({ get: jest.fn() } as unknown as ModuleRef, options, tap)
}

describe('EventDispatcher with a sink that does not settle', () => {
  let warn: jest.SpyInstance
  beforeEach(() => {
    // `Date` stays real: the realm guard refuses a replaced built-in, and a fake `Date` is one. `setImmediate` stays real to let a late rejection surface.
    jest.useFakeTimers({ doNotFake: ['Date', 'setImmediate'] })
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  /** Invariant: emit returns after the bound, with one warning that carries the type and id and nothing of the payload, and the next sink is served. */
  it('returns after 5 s, warns once, and still delivers to the next sink', async () => {
    const hung: IEventSink = { deliver: () => new Promise<void>(() => undefined) }
    const next = jest.fn(() => Promise.resolve())
    const dispatcher = dispatcherOver(hung, [{ deliver: next }])
    let done = false
    const emitting = dispatcher
      .emit('ai_tokens.settle.failed', 't1', undefined, { secret: 'payload-text' })
      .then(() => {
        done = true
      })
    await jest.advanceTimersByTimeAsync(SINK_DELIVERY_BOUND_MS - 1)
    expect(done).toBe(false)
    expect(next).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    await emitting
    expect(next).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith({
      event: LOG_EVENTS.sinkDeliveryTimedOut.event,
      eventId: expect.any(String) as unknown,
      eventType: 'ai_tokens.settle.failed',
      message: 'an event sink did not settle in time and was left running'
    })
    expect(JSON.stringify(warn.mock.calls)).not.toContain('payload-text')
  })

  /** Invariant: a delivery that rejects after the bound is absorbed, and is not written as a delivery failure. */
  it('absorbs a rejection that arrives after the bound', async () => {
    const unhandled = jest.fn()
    process.on('unhandledRejection', unhandled)
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    let reject: (reason: Error) => void = () => undefined
    const late: IEventSink = {
      deliver: () =>
        new Promise<void>((_resolve, rejectLate) => {
          reject = rejectLate
        })
    }
    const emitting = dispatcherOver(late).emit('ai_tokens.settle.failed', 't1', undefined, {})
    await jest.advanceTimersByTimeAsync(SINK_DELIVERY_BOUND_MS)
    await emitting
    reject(new Error('late'))
    await jest.advanceTimersByTimeAsync(10)
    await new Promise<void>((resolve) => {
      setImmediate(resolve)
    })
    process.off('unhandledRejection', unhandled)
    expect(unhandled).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })

  /** Invariant: a sink that settles in time leaves no timer running and no warning. */
  it('clears the timer of a sink that settles in time', async () => {
    const dispatcher = dispatcherOver({ deliver: () => Promise.resolve() })
    await dispatcher.emit('ai_tokens.usage.recorded', 't1', undefined, {})
    expect(jest.getTimerCount()).toBe(0)
    expect(warn).not.toHaveBeenCalled()
  })

  /** Invariant: a sink that fails in time is still a failed delivery, and clears its timer. */
  it('keeps a failure inside the bound a failed delivery', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    await dispatcherOver({ deliver: () => Promise.reject(new Error('down')) }).emit(
      'ai_tokens.usage.recorded',
      't1',
      undefined,
      {}
    )
    expect(error).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
    // A sink that rejects with something that is no Error is the same failed delivery.
    await dispatcherOver({
      deliver: () =>
        new Promise<void>((_resolve, rejectLater) => {
          setImmediate(rejectLater, NOT_AN_ERROR)
        })
    }).emit('ai_tokens.usage.recorded', 't1', undefined, {})
    expect(error).toHaveBeenCalledTimes(2)
  })
})
