/**
 * @fileoverview The readiness indicator: up on a ping, down on a failure or a timeout, up with a "no ping" detail for a store with
 * none, bounded below the core timeout, and no secret or error text in what it reports.
 * @layer test
 */

import type { ILedgerStore } from '@bymax-one/nest-ai-tokens'
import { AiTokensHealthIndicator, PING_TIMEOUT_MS } from './health.indicator'

/** A store with only a ping. */
function indicator(ping?: (signal?: AbortSignal) => Promise<void>): AiTokensHealthIndicator {
  return new AiTokensHealthIndicator({ ping } as unknown as ILedgerStore)
}

describe('AiTokensHealthIndicator', () => {
  /** The indicator is named for the library. */
  it('is named ai_tokens', () => {
    expect(indicator().name).toBe('ai_tokens')
  })

  /** A store that answers is up. */
  it('is up when the ping resolves', async () => {
    await expect(indicator(() => Promise.resolve()).check()).resolves.toEqual({ status: 'up' })
  })

  /** A store with no ping is up, and says so. */
  it('is up with a detail when the store has no ping', async () => {
    await expect(indicator().check()).resolves.toEqual({ status: 'up', details: { ping: 'not supported by the store' } })
  })

  /** A failing ping is down and its error text never leaves. */
  it('is down on a failing ping without the error text', async () => {
    const result = await indicator(() => Promise.reject(new Error('connection refused by db-host-marker'))).check()
    expect(result).toEqual({ status: 'down', details: { ping: 'failed' } })
    expect(JSON.stringify(result)).not.toContain('db-host-marker')
  })

  /** A synchronous throw is a failure too. */
  it('is down when the ping throws synchronously', async () => {
    const result = await indicator(() => {
      throw new Error('boom')
    }).check()
    expect(result.status).toBe('down')
  })

  /** A ping that never answers is cut off below the core timeout and its signal is aborted. */
  it('is down after the bound and aborts the ping', async () => {
    jest.useFakeTimers()
    let seen: AbortSignal | undefined
    const pending = indicator((signal) => {
      seen = signal
      return new Promise<void>(() => undefined)
    }).check()
    await jest.advanceTimersByTimeAsync(PING_TIMEOUT_MS)
    expect((await pending).status).toBe('down')
    expect(seen?.aborted).toBe(true)
    expect(PING_TIMEOUT_MS).toBeLessThan(5_000)
    jest.useRealTimers()
  })

  /** The core's own signal also stops the ping. */
  it('is down when the core aborts', async () => {
    const core = new AbortController()
    const pending = indicator(() => new Promise<void>(() => undefined)).check(core.signal)
    core.abort()
    expect((await pending).status).toBe('down')
  })
})
