/**
 * @fileoverview Already-settled promises made with the engine's own constructor, which the module
 * keeps from load time so a case that replaces `Promise` or `Promise.resolve` does not reach them.
 * @layer test
 */

const NativePromise = Promise

/** A fresh promise fulfilled with `value`. */
export function resolved<T>(value: T): Promise<T> {
  return new NativePromise((done) => {
    done(value)
  })
}

/** A fresh promise rejected with `reason`. */
export function rejected(reason: Error): Promise<never> {
  return new NativePromise((_done, fail) => {
    fail(reason)
  })
}

const nativeThen = Reflect.get(NativePromise.prototype, 'then') as (
  this: Promise<unknown>,
  onFulfilled: undefined,
  onRejected: () => undefined
) => Promise<unknown>

/**
 * `promise` itself, with a rejection handler attached now through the engine's own `then`. A test that fails an `expect` before it
 * awaits the promise leaves no unhandled rejection behind, and the test's own later `await` still sees the rejection.
 */
export function heard<T>(promise: Promise<T>): Promise<T> {
  void nativeThen.call(promise, undefined, () => undefined)
  return promise
}

/** A fresh promise of what `run` returns, rejected with what it throws. */
export function attempted<T>(run: () => T): Promise<T> {
  return new NativePromise((done) => {
    done(run())
  })
}
