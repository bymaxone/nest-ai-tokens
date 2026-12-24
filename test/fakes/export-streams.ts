/**
 * @fileoverview A spec helper for the admin exports: every export holds a slot and a timer until its stream closes, so a spec that opens
 * one and does not read it destroys it when the test ends, as a host that drops a stream would.
 * @layer test
 */

import { Readable } from 'node:stream'

/**
 * Destroys the streams a spec opened once each test ends. Call it once, at the top level of the spec file.
 */
export function destroyExportStreamsAfterEach(): void {
  const made: Readable[] = []
  const from = Readable.from.bind(Readable)
  let spy: jest.SpyInstance | undefined
  beforeEach(() => {
    spy = jest.spyOn(Readable, 'from').mockImplementation(((...given: Parameters<typeof from>) => {
      const stream = from(...given)
      made.push(stream)
      return stream
    }) as typeof Readable.from)
  })
  afterEach(async () => {
    for (const stream of made.splice(0)) stream.destroy()
    await new Promise<void>((resolve) => setImmediate(resolve))
    spy?.mockRestore()
  })
}
