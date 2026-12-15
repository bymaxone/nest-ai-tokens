/**
 * @fileoverview Starts a testing module and closes it after the test that started it, so the timers it runs stop with it.
 * @layer test
 */

/** The lifecycle of a compiled testing module this helper drives. */
interface Bootable {
  init(): Promise<unknown>
  close(): Promise<void>
}

const open: Bootable[] = []

afterEach(async () => {
  await Promise.all(open.splice(0).map((moduleRef) => moduleRef.close()))
})

/**
 * Initialize a compiled module and register it to be closed when the current test ends.
 *
 * @param moduleRef The compiled testing module.
 */
export async function initForTest(moduleRef: Bootable): Promise<void> {
  open.push(moduleRef)
  await moduleRef.init()
}
