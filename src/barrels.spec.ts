/**
 * @fileoverview Reads every name each barrel re-exports. A re-export compiles to a getter that only a read runs, so the barrels
 * stay inside the coverage gate with no exclusion, and a name that resolves to `undefined` (an import cycle, a removed
 * declaration behind a re-export) fails here.
 * @layer tests
 */
import * as prices from './prices'
import * as server from './server'
import * as config from './server/config'
import * as enforcement from './server/enforcement'
import * as errors from './server/errors'
import * as interfaces from './server/interfaces'
import * as services from './server/services'
import * as shared from './shared'
import * as normalizers from './shared/normalizers'

const BARRELS = { prices, server, config, enforcement, errors, interfaces, services, shared, normalizers }

describe('barrels', () => {
  /** The names are read here and nowhere else, so this is also what runs the barrels' functions for the coverage gate. */
  it('resolves every name each barrel re-exports', () => {
    const unresolved = Object.entries(BARRELS).flatMap(([barrel, names]) =>
      Object.entries(names)
        .filter(([, value]) => value === undefined)
        .map(([name]) => `${barrel}.${name}`),
    )
    expect(unresolved).toEqual([])
  })
})
