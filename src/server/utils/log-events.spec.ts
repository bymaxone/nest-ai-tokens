/**
 * @fileoverview Holds the catalog of log events and the README "Log events" table in step: the same codes, the same levels, and a
 * code in the catalog nothing writes is a code the README should not promise.
 * @layer server
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LOG_EVENTS } from './log-events'

const README = readFileSync(join(__dirname, '../../../README.md'), 'utf8')
const SECTION = README.slice(
  README.indexOf('### Log events'),
  README.indexOf('### Logging the cause of a store error')
)

/** The rows of the README table as [event, level]. */
function tableRows(): [string, string][] {
  const rows: [string, string][] = []
  for (const line of SECTION.split('\n')) {
    const match = /^\| `(AI_TOKENS_[A-Z_]+)`\s*\| (warn|error)\s*\|/.exec(line)
    if (match?.[1] !== undefined && match[2] !== undefined) rows.push([match[1], match[2]])
  }
  return rows
}

describe('the log event catalog', () => {
  /** The table lists every code of the catalog once, at the level the catalog writes it. */
  it('is listed in the README table, code for code and level for level', () => {
    const catalog = Object.values(LOG_EVENTS).map((def): [string, string] => [def.event, def.level])
    expect(tableRows().sort()).toEqual(catalog.sort())
  })

  /** A code is closed text: upper case, prefixed, and unique. */
  it('keeps every code unique and in the AI_TOKENS_ namespace', () => {
    const codes = Object.values(LOG_EVENTS).map((def) => def.event)
    expect(new Set(codes).size).toBe(codes.length)
    for (const code of codes) expect(code).toMatch(/^AI_TOKENS_[A-Z_]+$/)
  })

  /** The redis subpath writes its own line and cannot import the catalog; its literal must equal the catalog's code. */
  it('names the redis client error with the code the redis subpath writes', () => {
    const redis = readFileSync(join(__dirname, '../../redis/index.ts'), 'utf8')
    expect(redis).toContain(`'${LOG_EVENTS.redisClientError.event}'`)
    expect(redis).toContain(`'${LOG_EVENTS.redisClientError.tag}'`)
  })
})
