/**
 * @fileoverview Holds the observability log events and the README "Log events" table in step, and the literal each source writes.
 * @layer test
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Logger } from '@nestjs/common'
import {
  HOLDS_COUNT_FAILED,
  HOLDS_GAUGE_UNSUPPORTED,
  METRIC_RECORD_FAILED,
  OBSERVABILITY_LOG_EVENTS,
  warnEvent
} from './log-events'

const README = readFileSync(join(process.cwd(), 'README.md'), 'utf8')

describe('observability log events', () => {
  /** Every code is listed in the README as a warn event. */
  it('lists each code in the README log events table as a warn', () => {
    for (const def of OBSERVABILITY_LOG_EVENTS)
      expect(README).toMatch(new RegExp(`\\| \`${def.event}\`\\s*\\| warn\\s*\\|`))
  })

  /** Codes are closed upper-case names with the library prefix and distinct tags. */
  it('keeps closed, distinct codes and tags', () => {
    expect(new Set(OBSERVABILITY_LOG_EVENTS.map((each) => each.event)).size).toBe(
      OBSERVABILITY_LOG_EVENTS.length
    )
    for (const def of OBSERVABILITY_LOG_EVENTS) expect(def.event).toMatch(/^AI_TOKENS_OBS_[A-Z_]+$/)
  })

  /** The codes and tags are what the README documents, in this order. */
  it('pins every code and tag', () => {
    expect(OBSERVABILITY_LOG_EVENTS).toEqual([
      {
        event: 'AI_TOKENS_OBS_HOLDS_GAUGE_UNSUPPORTED',
        tag: 'ai_tokens.observability.holds_gauge_unsupported'
      },
      {
        event: 'AI_TOKENS_OBS_HOLDS_COUNT_FAILED',
        tag: 'ai_tokens.observability.holds_count_failed'
      },
      {
        event: 'AI_TOKENS_OBS_METRIC_RECORD_FAILED',
        tag: 'ai_tokens.observability.metric_record_failed'
      }
    ])
    expect(OBSERVABILITY_LOG_EVENTS).toEqual([
      HOLDS_GAUGE_UNSUPPORTED,
      HOLDS_COUNT_FAILED,
      METRIC_RECORD_FAILED
    ])
  })

  /** One warn object carries the closed code and the tag followed by the library's own text. */
  it('writes the code and the tagged text as one warn object', () => {
    const warn = jest.fn()
    warnEvent({ warn } as unknown as Logger, HOLDS_COUNT_FAILED, 'could not count')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith({
      event: 'AI_TOKENS_OBS_HOLDS_COUNT_FAILED',
      message: 'ai_tokens.observability.holds_count_failed could not count'
    })
  })

  /** A logger that throws loses the line and nothing else: a scrape or an event never fails on its account. */
  it('drops the line when the logger throws', () => {
    const warn = jest.fn(() => {
      throw new Error('logger down')
    })
    expect(() => {
      warnEvent({ warn } as unknown as Logger, HOLDS_COUNT_FAILED, 'could not count')
    }).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
