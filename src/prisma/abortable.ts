/**
 * @fileoverview A wait on a store call that also ends when a caller's signal aborts. The call itself is not cancelled; only the wait is.
 * @layer prisma
 */

/**
 * Run `run` and settle with its result, or reject with the reason of `signal` when it aborts first; a signal that is already aborted never starts the call.
 *
 * @param run The call to wait for.
 * @param signal The caller's signal, if any.
 * @returns The result of `run`.
 */
export function untilAborted<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason as Error)
      return
    }
    const stop = (): void => {
      signal?.removeEventListener('abort', stop)
      reject(signal?.reason as Error)
    }
    signal?.addEventListener('abort', stop)
    void (async (): Promise<void> => {
      try {
        resolve(await run())
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      } finally {
        signal?.removeEventListener('abort', stop)
      }
    })()
  })
}
