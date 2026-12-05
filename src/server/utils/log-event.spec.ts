/**
 * @fileoverview Unit tests of the log event writer: the shape of the object it hands the logger and the level it uses.
 * @layer server
 */

import type { Logger } from '@nestjs/common'
import { logEvent } from './log-event'
import type { LogEventDef } from './log-events'

const W: LogEventDef = { event: 'AI_TOKENS_X', level: 'warn' }
const E: LogEventDef = { event: 'AI_TOKENS_Y', level: 'error' }
const TAGGED: LogEventDef = { event: 'AI_TOKENS_Z', level: 'warn', tag: 'ai_tokens.z' }

function loggerOf(): { logger: Logger; warn: jest.Mock; error: jest.Mock } {
  const warn = jest.fn()
  const error = jest.fn()
  return { logger: { warn, error } as unknown as Logger, warn, error }
}

describe('logEvent', () => {
  /** The event is one object with the code, the message and the fields, written at the level asked for. */
  it('writes one object at the warn level', () => {
    const { logger, warn, error } = loggerOf()
    logEvent(logger, W, 'text', { count: 2, ok: true, id: 'a' })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith({
      event: 'AI_TOKENS_X',
      message: 'text',
      count: 2,
      ok: true,
      id: 'a'
    })
    expect(error).not.toHaveBeenCalled()
  })

  /** An error event goes to the error level and nowhere else. */
  it('writes one object at the error level', () => {
    const { logger, warn, error } = loggerOf()
    logEvent(logger, E, 'text')
    expect(error).toHaveBeenCalledWith({ event: 'AI_TOKENS_Y', message: 'text' })
    expect(warn).not.toHaveBeenCalled()
  })

  /** A field named like the code or the text cannot replace them. */
  it('lets no field replace the event or the message', () => {
    const { logger, warn } = loggerOf()
    logEvent(logger, W, 'text', { event: 'other', message: 'other' })
    expect(warn).toHaveBeenCalledWith({ event: 'AI_TOKENS_X', message: 'text' })
  })

  /** The old text tag of an event stays in front of the message, so a search on it still finds the line. */
  it('puts the tag of the entry in front of the message', () => {
    const { logger, warn } = loggerOf()
    logEvent(logger, TAGGED, 'text')
    expect(warn).toHaveBeenCalledWith({ event: 'AI_TOKENS_Z', message: 'ai_tokens.z text' })
  })

  /** The logger is the host's and can throw; a line it cannot write is dropped, so the caller carries on. */
  it('drops the line when the logger throws', () => {
    const warn = jest.fn(() => {
      throw new Error('logger down')
    })
    expect(() => {
      logEvent({ warn } as unknown as Logger, W, 'text')
    }).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  /** A logger without the level asked for is the same failure and is dropped the same way. */
  it('drops the line when the logger has no such level', () => {
    expect(() => {
      logEvent({} as unknown as Logger, E, 'text')
    }).not.toThrow()
  })
})
