/**
 * @fileoverview The `hold.release_failed` event: a hold that could not be released after a handler error is announced as a typed
 * event, and neither the handler's error nor a failing dispatcher is ever replaced by it.
 * @layer server/enforcement
 */

import { Logger } from '@nestjs/common'
import type { CallHandler } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { lastValueFrom, throwError } from 'rxjs'
import type { MeteringContext } from '../interfaces'
import type { EventDispatcher } from '../events/event-dispatcher'
import type { MeteringService } from '../services'
import type { RequestAiTokens } from './budget.guard'
import { Meter } from './decorators'
import { MeteringInterceptor } from './metering.interceptor'
import { asHttp } from '../../../test/fakes/http-execution-context'

const CONTEXT: MeteringContext = {
  tenantId: 'tenant-1',
  scope: { type: 'user', id: 'u1' },
  feature: 'chat.reply'
}
const HOLD = { id: 'hold-1' }

class Fixture {
  @Meter({ feature: 'chat.reply' })
  metered(): undefined {
    return undefined
  }
}
const fixture = new Fixture()

function build(
  release: () => Promise<unknown>,
  emit: () => Promise<void> | void
): {
  interceptor: MeteringInterceptor
  emit: jest.Mock<Promise<void> | void, [string, string, unknown, unknown]>
} {
  const emitter = jest.fn<Promise<void> | void, [string, string, unknown, unknown]>(emit)
  const metering = { release } as unknown as MeteringService
  return {
    interceptor: new MeteringInterceptor(new Reflector(), metering, {}, {
      emit: emitter
    } as unknown as EventDispatcher),
    emit: emitter
  }
}

async function run(interceptor: MeteringInterceptor, error: unknown): Promise<unknown> {
  const request: { aiTokens?: RequestAiTokens } = {
    aiTokens: { status: [], context: CONTEXT, hold: HOLD as never }
  }
  const context = asHttp({
    getHandler: () => Reflect.get(fixture, 'metered'),
    getClass: () => Fixture,
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => ({}) })
  })
  const handler: CallHandler = { handle: () => throwError(() => error) }
  return lastValueFrom(interceptor.intercept(context, handler)).catch((caught: unknown) => caught)
}

describe('MeteringInterceptor — hold.release_failed', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined))
  afterEach(() => jest.restoreAllMocks())

  /** The event carries the tenant, the payer scope and the code of the failure, and no id. */
  it('emits the typed event with the error code only', async () => {
    const failure = Object.assign(new Error('store down'), { code: 'STORE_DOWN' })
    const { interceptor, emit } = build(
      () => Promise.reject(failure),
      () => undefined
    )
    const boom = new Error('handler exploded')
    expect(await run(interceptor, boom)).toBe(boom)
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith(
      'ai_tokens.hold.release_failed',
      'tenant-1',
      { type: 'user', id: 'u1' },
      { errorCode: 'STORE_DOWN' }
    )
  })

  /** An error without a code announces an empty payload, never its text. */
  it('leaves out the code of an error that has none and never its message', async () => {
    const { interceptor, emit } = build(
      () => Promise.reject(new Error('secret text')),
      () => undefined
    )
    await run(interceptor, new Error('handler exploded'))
    expect(emit.mock.calls[0]?.[3]).toStrictEqual({})
  })

  /** A release that works announces nothing. */
  it('emits nothing when the release succeeds', async () => {
    const { interceptor, emit } = build(
      () => Promise.resolve(undefined),
      () => undefined
    )
    const boom = new Error('handler exploded')
    expect(await run(interceptor, boom)).toBe(boom)
    expect(emit).not.toHaveBeenCalled()
  })

  /** A dispatcher that fails must never replace the handler's error. */
  it.each([
    ['rejects', (): Promise<void> => Promise.reject(new Error('sink down'))],
    [
      'throws',
      (): void => {
        throw new Error('sink down')
      }
    ]
  ])('keeps the handler error when the dispatcher %s', async (_label, emit) => {
    const { interceptor } = build(() => Promise.reject(new Error('store down')), emit)
    const boom = new Error('handler exploded')
    expect(await run(interceptor, boom)).toBe(boom)
  })

  /** Without a dispatcher (a host that builds the interceptor itself) the failure is only logged. */
  it('keeps the handler error when there is no dispatcher', async () => {
    const metering = {
      release: () => Promise.reject(new Error('store down'))
    } as unknown as MeteringService
    const boom = new Error('handler exploded')
    expect(await run(new MeteringInterceptor(new Reflector(), metering, {}), boom)).toBe(boom)
  })

  /** Invariant: a handler that fails with a value whose type cannot be read (a revoked Proxy) still has its hold released and its error handed on as it is. */
  it('releases the hold and keeps the error when the handler throws a revoked Proxy', async () => {
    const release = jest.fn(() => Promise.resolve(undefined))
    const { interceptor } = build(release, () => undefined)
    const { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    const request: { aiTokens?: RequestAiTokens } = {
      aiTokens: { status: [], context: CONTEXT, hold: HOLD as never }
    }
    const context = asHttp({
      getHandler: () => Reflect.get(fixture, 'metered'),
      getClass: () => Fixture,
      switchToHttp: () => ({ getRequest: () => request, getResponse: () => ({}) })
    })
    const handler: CallHandler = { handle: () => throwError(() => proxy) }
    // The caught value is boxed: a promise that resolved with the Proxy itself would read its `then`, which a revoked Proxy refuses.
    const caught = await lastValueFrom(interceptor.intercept(context, handler)).then(
      () => ({ value: undefined }),
      (value: unknown) => ({ value })
    )
    expect(caught.value).toBe(proxy)
    expect(release).toHaveBeenCalledTimes(1)
  })
})
