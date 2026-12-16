/**
 * @fileoverview The event dispatcher: how an event reaches the configured sinks and how a failing one is contained.
 * @layer server
 */

import { Logger } from '@nestjs/common'
import type { ModuleRef } from '@nestjs/core'
import type { AiTokensEvent } from '../../shared'
import type { ResolvedAiTokensOptions } from '../config'
import type { IEventSink } from '../interfaces'
import { LOG_EVENTS } from '../utils/log-events'
import { EventDispatcher } from './event-dispatcher'
import { ObservabilityTap } from './observability-tap'

/** A capturing sink; failing sinks reject. */
function capturingSink(): { sink: IEventSink; delivered: AiTokensEvent[] } {
  const delivered: AiTokensEvent[] = []
  const sink: IEventSink = {
    deliver: (event) => {
      delivered.push(event)
      return Promise.resolve()
    }
  }
  return { sink, delivered }
}

/** Assemble a dispatcher with the given events options and a mock DI container. */
function makeDispatcher(over: {
  emitter?: boolean
  sink?: IEventSink
  get?: jest.Mock
  tap?: ObservabilityTap
}): EventDispatcher {
  const options = { events: { emitter: over.emitter ?? false, sink: over.sink } } as Pick<
    ResolvedAiTokensOptions,
    'events'
  >
  const moduleRef = { get: over.get ?? jest.fn() } as unknown as ModuleRef
  return new EventDispatcher(moduleRef, options, over.tap)
}

describe('EventDispatcher', () => {
  /** The sink receives a unique-id envelope with bigints as decimal strings. */
  it('delivers to the sink with bigints serialized and unique ids', async () => {
    const { sink, delivered } = capturingSink()
    const dispatcher = makeDispatcher({ sink })
    await dispatcher.emit(
      'ai_tokens.usage.recorded',
      't1',
      { type: 'user', id: 'u1' },
      { billedCostNanoUsd: 5_000_000n }
    )
    await dispatcher.emit('ai_tokens.usage.recorded', 't1', undefined, { billedCostNanoUsd: 6n })
    expect(delivered[0]).toMatchObject({
      tenantId: 't1',
      scope: { type: 'user', id: 'u1' },
      data: { billedCostNanoUsd: '5000000' }
    })
    expect(delivered[0]?.occurredAt).toBeInstanceOf(Date)
    expect(delivered[0]?.id).not.toBe(delivered[1]?.id)
    expect(delivered[1]?.scope).toBeUndefined()
  })

  /** A sink failure is logged and never rethrown. */
  it('logs and swallows a sink failure', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    const sink: IEventSink = { deliver: () => Promise.reject(new Error('webhook down')) }
    const dispatcher = makeDispatcher({ sink })
    await expect(
      dispatcher.emit('ai_tokens.usage.recorded', 't1', undefined, {})
    ).resolves.toBeUndefined()
    expect(errorSpy).toHaveBeenCalledWith({
      event: LOG_EVENTS.sinkDeliveryFailed.event,
      eventId: expect.any(String) as unknown,
      eventType: 'ai_tokens.usage.recorded',
      message: 'an event sink delivery failed'
    })
  })

  /** A delivery promise that carries a `then` of its own is refused before it is awaited, and counted as a failed delivery. */
  it('refuses a sink promise with a then of its own and logs a failed delivery', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    const forged = jest.fn()
    const sink: IEventSink = { deliver: () => Object.assign(Promise.resolve(), { then: forged }) }
    const dispatcher = makeDispatcher({ sink })
    await expect(
      dispatcher.emit('ai_tokens.usage.recorded', 't1', undefined, {})
    ).resolves.toBeUndefined()
    expect(forged).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith({
      event: LOG_EVENTS.sinkDeliveryFailed.event,
      eventId: expect.any(String) as unknown,
      eventType: 'ai_tokens.usage.recorded',
      message: 'an event sink delivery failed'
    })
  })

  /** With no sink configured, emit is a safe no-op. */
  it('is a no-op when no sink is configured', async () => {
    const dispatcher = makeDispatcher({})
    await expect(dispatcher.emit('ai_tokens.audit', 't1', undefined, {})).resolves.toBeUndefined()
  })

  /** After init, the emitter channel receives the envelope with bigints intact; the sink also delivers. */
  it('emits on the emitter channel with bigints intact', async () => {
    const emitter = { emit: jest.fn() }
    const { sink, delivered } = capturingSink()
    const dispatcher = makeDispatcher({
      emitter: true,
      sink,
      get: jest.fn().mockReturnValue(emitter)
    })
    await dispatcher.onModuleInit()
    await dispatcher.emit('ai_tokens.usage.recorded', 't1', undefined, { billedCostNanoUsd: 7n })
    expect(emitter.emit).toHaveBeenCalledWith(
      'ai_tokens.usage.recorded',
      expect.objectContaining({ data: { billedCostNanoUsd: 7n } })
    )
    expect(delivered).toHaveLength(1)
  })

  /** An emitter listener failure is logged and never rethrown; the sink still delivers. */
  it('logs and swallows an emitter listener failure', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    const emitter = {
      emit: jest.fn(() => {
        throw new Error('listener boom')
      })
    }
    const { sink, delivered } = capturingSink()
    const dispatcher = makeDispatcher({
      emitter: true,
      sink,
      get: jest.fn().mockReturnValue(emitter)
    })
    await dispatcher.onModuleInit()
    await expect(
      dispatcher.emit('ai_tokens.usage.recorded', 't1', undefined, {})
    ).resolves.toBeUndefined()
    expect(errorSpy).toHaveBeenCalledWith({
      event: LOG_EVENTS.emitterListenerFailed.event,
      eventId: expect.any(String) as unknown,
      eventType: 'ai_tokens.usage.recorded',
      message: 'an event emitter listener failed'
    })
    expect(delivered).toHaveLength(1)
  })

  /** The host's logger can throw while the failure of a sink or a listener is written; emit() still resolves and the next sink still delivers. */
  it('resolves when a sink and the logger both throw, and still reaches the next sink', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {
      throw new Error('logger down')
    })
    const emitter = {
      emit: jest.fn(() => {
        throw new Error('listener boom')
      })
    }
    const failing: IEventSink = { deliver: () => Promise.reject(new Error('webhook down')) }
    const { sink: next, delivered } = capturingSink()
    const tap = new ObservabilityTap()
    tap.addEventSink(next)
    const dispatcher = makeDispatcher({
      emitter: true,
      sink: failing,
      tap,
      get: jest.fn().mockReturnValue(emitter)
    })
    await dispatcher.onModuleInit()
    await expect(
      dispatcher.emit('ai_tokens.usage.recorded', 't1', undefined, {})
    ).resolves.toBeUndefined()
    expect(errorSpy).toHaveBeenCalledTimes(2)
    expect(delivered).toHaveLength(1)
    errorSpy.mockRestore()
  })

  /** When the emitter peer is absent, the sink still delivers. */
  it('still delivers via the sink when the emitter peer is absent', async () => {
    const { sink, delivered } = capturingSink()
    const dispatcher = makeDispatcher({
      emitter: true,
      sink,
      get: jest.fn(() => {
        throw new Error('absent')
      })
    })
    await dispatcher.onModuleInit()
    await dispatcher.emit('ai_tokens.usage.recorded', 't1', undefined, {})
    expect(delivered).toHaveLength(1)
  })

  /** audit() reads the tenant from details, falling back to empty. */
  it('emits an audit event with the tenant read from details', async () => {
    const { sink, delivered } = capturingSink()
    const dispatcher = makeDispatcher({ sink })
    await dispatcher.audit('price.upsert', { tenantId: 't9', model: 'gpt-5' })
    await dispatcher.audit('price.upsert', { model: 'gpt-5' })
    expect(delivered[0]).toMatchObject({
      tenantId: 't9',
      type: 'ai_tokens.audit',
      data: { action: 'price.upsert', details: { tenantId: 't9', model: 'gpt-5' } }
    })
    expect(delivered[1]?.tenantId).toBe('')
  })

  /** An actor given to audit() is carried on the event; none given leaves no `actor` key at all. */
  it('carries the actor of an audit event only when there is one', async () => {
    const { sink, delivered } = capturingSink()
    const dispatcher = makeDispatcher({ sink })
    await dispatcher.audit('price.upsert', { tenantId: 't9' }, 'ops')
    await dispatcher.audit('price.upsert', { tenantId: 't9' })
    await dispatcher.audit('price.upsert', { tenantId: 't9' }, undefined)
    expect(delivered[0]?.data).toMatchObject({ actor: 'ops' })
    expect(Object.keys(delivered[1]?.data as object)).not.toContain('actor')
    expect(Object.keys(delivered[2]?.data as object)).not.toContain('actor')
  })

  /** The tap's sinks receive every event next to the configured sink, which keeps receiving it. */
  it('delivers to the configured sink and to the sinks of the tap', async () => {
    const host = capturingSink()
    const extra = capturingSink()
    const tap = new ObservabilityTap()
    tap.addEventSink(extra.sink)
    await makeDispatcher({ sink: host.sink, tap }).emit(
      'ai_tokens.usage.recorded',
      't1',
      undefined,
      { billedCostNanoUsd: 5n }
    )
    expect(host.delivered).toHaveLength(1)
    expect(extra.delivered).toHaveLength(1)
    expect(extra.delivered[0]?.data).toEqual({ billedCostNanoUsd: '5' })
  })

  /** The tap's sinks receive the event when the host configured none. */
  it('delivers to a tap sink without a configured sink', async () => {
    const extra = capturingSink()
    const tap = new ObservabilityTap()
    tap.addEventSink(extra.sink)
    await makeDispatcher({ tap }).emit('ai_tokens.usage.recorded', 't1', undefined, {})
    expect(extra.delivered).toHaveLength(1)
  })

  /** A tap sink that throws is logged, never rethrown, and neither the host's sink nor the next tap sink misses the event. */
  it('contains a failing tap sink', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    const host = capturingSink()
    const next = capturingSink()
    const tap = new ObservabilityTap()
    tap.addEventSink({ deliver: () => Promise.reject(new Error('metrics down')) })
    tap.addEventSink(next.sink)
    await expect(
      makeDispatcher({ sink: host.sink, tap }).emit('ai_tokens.usage.recorded', 't1', undefined, {})
    ).resolves.toBeUndefined()
    expect(host.delivered).toHaveLength(1)
    expect(next.delivered).toHaveLength(1)
    expect(errorSpy).toHaveBeenCalledTimes(1)
  })
})
