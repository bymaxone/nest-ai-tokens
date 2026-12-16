/**
 * @fileoverview The Jest environment of the unit run: `node`, plus a check at teardown for the real timers a spec file left
 * pending. Every one is cleared, so a pending timer cannot keep the file's context alive between runs in one process. One
 * that code under `src/` started fails the suite, unless `testEnvironmentOptions.failOnSrcTimer` is `false`: it means a
 * module was not closed, or a `src` service did not stop its timer. The check runs at teardown because a hook of a setup
 * file runs before the spec's own top-level `afterAll`, where a module may still be closed.
 * @layer test
 */

import { join, sep } from 'node:path'
import { promisify } from 'node:util'
import { TestEnvironment } from 'jest-environment-node'

/**
 * The `node` environment with ownership of the real timers a spec file starts: each one is recorded with its
 * stack, and at teardown every one still pending is cleared. A pending timer started from `src/` also fails the
 * file, unless `testEnvironmentOptions.failOnSrcTimer` is `false`.
 */
export default class TimerGuardEnvironment extends TestEnvironment {
  constructor(config, context) {
    super(config, context)
    this.failOnSrcTimer = config.projectConfig.testEnvironmentOptions.failOnSrcTimer !== false
    this.sourceRoot = join(config.projectConfig.rootDir, 'src') + sep
    this.started = []
  }

  async setup() {
    await super.setup()
    this.guard('setTimeout', 'clearTimeout')
    this.guard('setInterval', 'clearInterval')
  }

  /** Record every timer the file starts, with the stack of the call that started it. */
  guard(setName, clearName) {
    const start = this.global[setName]
    const stop = this.global[clearName]
    const guarded = (...args) => {
      const handle = start(...args)
      // The environment's own `Error` maps the stack back to the TypeScript sources.
      this.started.push({
        handle,
        stop,
        setName,
        delay: args[1],
        stack: new this.global.Error().stack
      })
      return handle
    }
    const custom = Object.getOwnPropertyDescriptor(start, promisify.custom)
    if (custom !== undefined) Object.defineProperty(guarded, promisify.custom, custom)
    this.global[setName] = guarded
  }

  async teardown() {
    const owned = []
    for (const { handle, stop, setName, delay, stack } of this.started) {
      // Node marks a timer that has fired or was cleared.
      if (handle._destroyed) continue
      stop(handle)
      // Line 0 is the message and line 1 the wrapper: line 2 is the caller, which owns the timer.
      const caller = (stack.split('\n')[2] ?? '').trim()
      if (caller.includes(this.sourceRoot) && !caller.includes('.spec.ts'))
        owned.push(`${setName} ${delay} ms ${caller}`)
    }
    this.started = []
    await super.teardown()
    if (this.failOnSrcTimer && owned.length > 0)
      throw new Error(
        `timers started by src were still pending when the spec file ended:\n${owned.join('\n')}`
      )
  }
}
