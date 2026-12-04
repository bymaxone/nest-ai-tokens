/**
 * @fileoverview The bound on a wait for a host's promise: it ends when the promise settles or when the time is up, whichever is first. The
 * promise is waited for by a native `await` inside the promise constructor, so no chain or combinator on the host's promise decides the
 * outcome. The work is never cancelled, and a rejection that comes after the bound is taken here, so it never goes unhandled, whatever
 * the value it rejected with.
 * @layer server
 */

/**
 * What a rejection reaches the caller as: an `Error` stays as it is, anything else becomes an `Error` that says the work failed. The
 * test reads the value's prototype, which throws for a revoked Proxy or one whose trap throws, so a value that cannot be read is one
 * that is not an `Error`.
 */
function asError(error: unknown): Error {
  try {
    return error instanceof Error ? error : new Error('failed')
  } catch {
    return new Error('failed')
  }
}

/**
 * Wait for `work`, at most `ms` milliseconds.
 *
 * @param work The promise to wait for.
 * @param ms The bound, in milliseconds. The timer is cleared as soon as `work` settles, so none is left running.
 * @returns `true` when `work` resolved within the bound, `false` when the time ran out first.
 * @throws What `work` rejected with, when it rejected within the bound.
 */
export function boundedWait(work: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => {
      resolve(false)
    }, ms)
    void (async (): Promise<void> => {
      try {
        await work
        resolve(true)
      } catch (error) {
        // After the bound the promise above is settled already, so this call changes nothing: the late failure is absorbed here.
        reject(asError(error))
      } finally {
        clearTimeout(timer)
      }
    })()
  })
}
