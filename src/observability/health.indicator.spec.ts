/**
 * @fileoverview The readiness indicator: up on a ping, down on a failure or a timeout, up with a "no ping" detail for a store with
 * none, bounded below the core timeout, one ping in flight at a time that is replaced once it is too old, and no secret or error text in what it reports.
 * @layer test
 */

import type { ILedgerStore } from '@bymax-one/nest-ai-tokens'
import { AiTokensHealthIndicator, MAX_PING_AGE_MS, PING_TIMEOUT_MS } from './health.indicator'

/** A store with only a ping. */
function indicator(ping?: (signal?: AbortSignal) => Promise<void>): AiTokensHealthIndicator {
  return new AiTokensHealthIndicator({ ping } as unknown as ILedgerStore)
}

describe('AiTokensHealthIndicator', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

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
    await expect(indicator().check()).resolves.toEqual({
      status: 'up',
      details: { ping: 'not supported by the store' }
    })
  })

  /** A failing ping is down and its error text never leaves. */
  it('is down on a failing ping without the error text', async () => {
    const result = await indicator(() =>
      Promise.reject(new Error('connection refused by db-host-marker'))
    ).check()
    expect(result).toEqual({ status: 'down', details: { ping: 'failed' } })
    expect(JSON.stringify(result)).not.toContain('db-host-marker')
  })

  /** A synchronous throw is a failure too. */
  it('is down when the ping throws synchronously, and the next check pings again', async () => {
    const ping = jest
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('boom')
      })
      .mockResolvedValue(undefined)
    const probe = indicator(ping)
    expect((await probe.check()).status).toBe('down')
    expect((await probe.check()).status).toBe('up')
  })

  /** A ping that never answers is cut off below the core timeout. */
  it('is down after the bound', async () => {
    jest.useFakeTimers()
    const pending = indicator(() => new Promise<void>(() => undefined)).check()
    await jest.advanceTimersByTimeAsync(PING_TIMEOUT_MS)
    expect((await pending).status).toBe('down')
    expect(PING_TIMEOUT_MS).toBeLessThan(5_000)
  })

  /** The ping is sent without a signal, because the store's wait would end at an abort while its query kept running. */
  it('sends the ping with no signal', async () => {
    const ping = jest.fn((..._args: unknown[]) => Promise.resolve())
    await indicator(ping).check()
    expect(ping.mock.calls).toEqual([[]])
  })

  /** A stalled store gets one ping, however many checks come while it is unanswered, and each check reports down at its own bound. */
  it('sends no second ping while the first is unanswered', async () => {
    jest.useFakeTimers()
    const ping = jest.fn(() => new Promise<void>(() => undefined))
    const probe = indicator(ping)
    const first = probe.check()
    await jest.advanceTimersByTimeAsync(PING_TIMEOUT_MS)
    const second = probe.check()
    await jest.advanceTimersByTimeAsync(PING_TIMEOUT_MS)
    expect([(await first).status, (await second).status]).toEqual(['down', 'down'])
    expect(ping).toHaveBeenCalledTimes(1)
  })

  /** Checks that arrive together share one ping and one answer. */
  it('shares one ping between checks that arrive together', async () => {
    let answer: () => void = () => undefined
    const ping = jest.fn(() => new Promise<void>((resolve) => (answer = resolve)))
    const probe = indicator(ping)
    const both = Promise.all([probe.check(), probe.check()])
    answer()
    expect((await both).map((result) => result.status)).toEqual(['up', 'up'])
    expect(ping).toHaveBeenCalledTimes(1)
  })

  /** Once the stalled ping fails or answers, the next check sends a new one. */
  it('sends a new ping after the earlier one has settled', async () => {
    let answer: () => void = () => undefined
    const ping = jest.fn(() => new Promise<void>((resolve) => (answer = resolve)))
    const probe = indicator(ping)
    const first = probe.check()
    answer()
    await first
    const second = probe.check()
    answer()
    expect((await second).status).toBe('up')
    expect(ping).toHaveBeenCalledTimes(2)
  })

  /** A failed ping does not stay in flight, so a later check sends another. */
  it('sends a new ping after a failed one', async () => {
    const ping = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(undefined)
    const probe = indicator(ping)
    expect((await probe.check()).status).toBe('down')
    expect((await probe.check()).status).toBe('up')
  })

  /** The core's own signal also stops the ping. */
  it('is down when the core aborts', async () => {
    const core = new AbortController()
    const pending = indicator(() => new Promise<void>(() => undefined)).check(core.signal)
    core.abort()
    expect((await pending).status).toBe('down')
  })

  /** A signal that arrives already aborted sends nothing. */
  it('is down and sends no ping for a signal that is already aborted', async () => {
    const ping = jest.fn(() => Promise.resolve())
    await expect(indicator(ping).check(AbortSignal.abort())).resolves.toEqual({
      status: 'down',
      details: { ping: 'failed' }
    })
    expect(ping).not.toHaveBeenCalled()
  })

  /** A ping that never settles stops holding the indicator down once it is older than the window, and the next ping answers. */
  it('sends a replacement once the ping in flight is older than the window, and is up when it answers', async () => {
    jest.useFakeTimers()
    const ping = jest
      .fn()
      .mockImplementationOnce(() => new Promise<void>(() => undefined))
      .mockResolvedValue(undefined)
    const probe = indicator(ping)
    const hung = probe.check()
    await jest.advanceTimersByTimeAsync(PING_TIMEOUT_MS)
    expect((await hung).status).toBe('down')
    await jest.advanceTimersByTimeAsync(MAX_PING_AGE_MS)
    expect((await probe.check()).status).toBe('up')
    expect(ping).toHaveBeenCalledTimes(2)
  })

  /** Inside the window the hung ping is still shared, and past it only one replacement goes out however many checks come. */
  it('sends at most one replacement per window', async () => {
    jest.useFakeTimers()
    const ping = jest.fn(() => new Promise<void>(() => undefined))
    const probe = indicator(ping)
    void probe.check()
    await jest.advanceTimersByTimeAsync(MAX_PING_AGE_MS - 1)
    void probe.check()
    expect(ping).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(1)
    void probe.check()
    void probe.check()
    expect(ping).toHaveBeenCalledTimes(2)
    await jest.advanceTimersByTimeAsync(MAX_PING_AGE_MS)
    void probe.check()
    expect(ping).toHaveBeenCalledTimes(3)
  })

  /** The ping that was replaced settling late does not clear the mark of its replacement, so a check still shares the new one. */
  it('keeps the replacement in flight when the replaced ping settles late', async () => {
    jest.useFakeTimers()
    const answers: (() => void)[] = []
    const ping = jest.fn(() => new Promise<void>((resolve) => answers.push(resolve)))
    const probe = indicator(ping)
    void probe.check()
    await jest.advanceTimersByTimeAsync(MAX_PING_AGE_MS)
    void probe.check()
    answers[0]?.()
    await jest.advanceTimersByTimeAsync(0)
    void probe.check()
    expect(ping).toHaveBeenCalledTimes(2)
  })

  /** The age of the ping is read from a clock that does not step, so a wall clock set back an hour does not keep a hung ping shared. */
  it('sends a replacement when the wall clock steps back while the ping is hung', async () => {
    jest.useFakeTimers()
    const ping = jest
      .fn()
      .mockImplementationOnce(() => new Promise<void>(() => undefined))
      .mockResolvedValue(undefined)
    const probe = indicator(ping)
    void probe.check()
    jest.setSystemTime(Date.now() - 3_600_000)
    await jest.advanceTimersByTimeAsync(MAX_PING_AGE_MS)
    expect((await probe.check()).status).toBe('up')
    expect(ping).toHaveBeenCalledTimes(2)
  })
})
