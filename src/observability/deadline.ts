/**
 * @fileoverview The bound the observability reads put on a store call: a promise that rejects when the time is up or the caller's
 * signal aborts, built with the promise constructor and a native `await` so no chain or combinator decides the outcome.
 * @layer observability
 */

/**
 * Run `run` and settle with its result, or reject when `ms` pass or `parent` aborts, whichever is first.
 *
 * @param run The call to bound; it receives a signal that aborts when the bound is reached.
 * @param ms The bound, in milliseconds.
 * @param parent An optional signal of the caller that also ends the wait.
 * @returns The result of `run`.
 */
export function withDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  ms: number,
  parent?: AbortSignal
): Promise<T> {
  const own = new AbortController()
  const stop = (): void => {
    own.abort()
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(stop, ms)
    const release = (): void => {
      clearTimeout(timer)
      parent?.removeEventListener('abort', stop)
      own.signal.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      release()
      reject(new Error('deadline'))
    }
    own.signal.addEventListener('abort', onAbort)
    parent?.addEventListener('abort', stop, { once: true })
    if (parent?.aborted === true) stop()
    void (async (): Promise<void> => {
      try {
        resolve(await run(own.signal))
      } catch (error) {
        reject(error instanceof Error ? error : new Error('failed'))
      } finally {
        release()
      }
    })()
  })
}
