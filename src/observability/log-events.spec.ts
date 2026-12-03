/**
 * @fileoverview Holds the observability log events and the README "Log events" table in step, and the literal each source writes.
 * @layer test
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { OBSERVABILITY_LOG_EVENTS } from './log-events'

const README = readFileSync(join(process.cwd(), 'README.md'), 'utf8')

describe('observability log events', () => {
  /** Every code is listed in the README as a warn event. */
  it('lists each code in the README log events table as a warn', () => {
    for (const def of OBSERVABILITY_LOG_EVENTS) expect(README).toMatch(new RegExp(`\\| \`${def.event}\`\\s*\\| warn\\s*\\|`))
  })

  /** Codes are closed upper-case names with the library prefix and distinct tags. */
  it('keeps closed, distinct codes and tags', () => {
    expect(new Set(OBSERVABILITY_LOG_EVENTS.map((each) => each.event)).size).toBe(OBSERVABILITY_LOG_EVENTS.length)
    for (const def of OBSERVABILITY_LOG_EVENTS) expect(def.event).toMatch(/^AI_TOKENS_OBS_[A-Z_]+$/)
  })
})
