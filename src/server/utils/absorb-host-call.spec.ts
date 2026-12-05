/**
 * @fileoverview What the wait on a host callback does with a promise that tries to decide its own outcome.
 * @layer server
 */

import { Logger } from '@nestjs/common'
import { absorbHostCall, absorbHostCallAndWait } from './absorb-host-call'
import { LOG_EVENTS } from './log-events'

/** The one object a refused promise is logged as, whatever wrote the call. */
const REFUSAL = {
  error: 'name=AiTokensException code=AI_TOKENS_INVALID_CONFIG',
  event: LOG_EVENTS.settleFailed.event,
  message: 'ai_tokens.settle.failed a call into the host failed'
}

describe('absorbHostCallAndWait', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  /** A callback promise that carries a `then` of its own is refused before it is awaited: its `then` never runs and the refusal is logged once. */
  it('refuses a promise with a then of its own and logs the refusal', async () => {
    const logger = new Logger('t')
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const forged = jest.fn()
    await expect(
      absorbHostCallAndWait(logger, LOG_EVENTS.settleFailed, () =>
        Object.assign(Promise.resolve(), { then: forged })
      )
    ).resolves.toBeUndefined()
    expect(forged).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(REFUSAL)
  })

  /** The wait stays pending until the callback's promise resolves, and logs nothing when it does. */
  it('stays pending until the callback promise resolves and logs nothing', async () => {
    const logger = new Logger('t')
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
    let release: () => void = () => undefined
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    let done = false
    const waited = absorbHostCallAndWait(logger, LOG_EVENTS.settleFailed, () => pending).then(
      () => {
        done = true
      }
    )
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(done).toBe(false)
    release()
    await waited
    expect(done).toBe(true)
    expect(warn).not.toHaveBeenCalled()
  })

  /** A callback that returns no promise at all is accepted and logs nothing. */
  it('accepts a plain value without a line', async () => {
    const logger = new Logger('t')
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
    await expect(
      absorbHostCallAndWait(logger, LOG_EVENTS.settleFailed, () => 1)
    ).resolves.toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('absorbHostCall', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  /** A callback promise that carries a `then` of its own is refused here as it is in the wait: its `then` never runs and the refusal is logged once. */
  it('refuses a promise with a then of its own and logs the refusal once', async () => {
    const logger = new Logger('t')
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const forged = jest.fn()
    absorbHostCall(logger, LOG_EVENTS.settleFailed, () =>
      Object.assign(Promise.resolve(), { then: forged })
    )
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(forged).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(REFUSAL)
  })

  /** The call is made before the function returns, and a callback that returns a plain promise or value logs nothing. */
  it('calls the callback at once and logs nothing for a plain promise or value', async () => {
    const logger = new Logger('t')
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const call = jest.fn(() => Promise.resolve(1))
    absorbHostCall(logger, LOG_EVENTS.settleFailed, call)
    expect(call).toHaveBeenCalledTimes(1)
    absorbHostCall(logger, LOG_EVENTS.settleFailed, () => 1)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(warn).not.toHaveBeenCalled()
  })
})
