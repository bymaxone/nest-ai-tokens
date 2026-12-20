/**
 * @fileoverview The bound on one admin read: it ends when the work settles, when the time is up or when the caller aborts, whichever is
 * first. The work is handed a signal so a store that honours it can stop, and a failure that comes after the bound is taken here, so it
 * never goes unhandled.
 * @layer admin
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { MAX_TIMER_DELAY_MS } from './admin-options'

/** The refusal of a read that did not finish: only the reason is given. */
function unfinished(reason: 'timeout' | 'aborted'): AiTokensException {
  return new AiTokensException('AI_TOKENS_STORE_UNAVAILABLE', undefined, { reason })
}

/**
 * What a rejection reaches the caller as: an `Error` stays as it is, anything else becomes an `Error` that says the work failed. The
 * test reads the value's prototype, which throws for a revoked proxy, so a value that cannot be read is one that is not an `Error`.
 */
function asError(error: unknown): Error {
  try {
    return error instanceof Error ? error : new Error('failed')
  } catch {
    return new Error('failed')
  }
}

/**
 * Run `work` for at most `timeoutMs`.
 *
 * @param work The read; it receives a signal that fires when the bound or the caller's own signal ends the wait.
 * @param timeoutMs The bound, in milliseconds; a value above the largest timer delay is lowered to it.
 * @param signal The caller's signal, if any.
 * @returns What `work` resolved with.
 * @throws {AiTokensException} `AI_TOKENS_STORE_UNAVAILABLE` with reason `timeout` or `aborted`, or what `work` rejected with when it
 * rejected first.
 */
export function withBound<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(unfinished('aborted'))
      return
    }
    const controller = new AbortController()
    const finish = (settle: () => void): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      settle()
    }
    const end = (reason: 'timeout' | 'aborted'): void => {
      finish(() => {
        reject(unfinished(reason))
      })
      controller.abort()
    }
    const onAbort = (): void => {
      end('aborted')
    }
    const timer = setTimeout(
      () => {
        end('timeout')
      },
      Math.min(timeoutMs, MAX_TIMER_DELAY_MS)
    )
    signal?.addEventListener('abort', onAbort, { once: true })
    void (async (): Promise<void> => {
      try {
        const value = await work(controller.signal)
        finish(() => {
          resolve(value)
        })
      } catch (error) {
        // After the bound the promise is settled already, so this call changes nothing: the late failure is absorbed here.
        finish(() => {
          reject(asError(error))
        })
      }
    })()
  })
}
