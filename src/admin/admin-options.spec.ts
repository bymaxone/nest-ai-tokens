/**
 * @fileoverview The options of the admin reads: defaults, each bound, the refusal of an unknown key or a wrong type,
 * and the one default that follows the module's own reporting limit.
 * @layer test
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { DEFAULT_ADMIN_OPTIONS, resolveAdminOptions } from './admin-options'

/** The reason carried by the invalid-config exception a call throws. */
function reasonOf(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(AiTokensException)
    const body = (error as AiTokensException).getResponse() as {
      error: { code: string; details: { reason: string } }
    }
    expect(body.error.code).toBe('AI_TOKENS_INVALID_CONFIG')
    return body.error.details.reason
  }
  throw new Error('expected a refusal')
}

describe('resolveAdminOptions', () => {
  /** No options at all gives the documented defaults, and the export bound follows the module. */
  it('fills every default and takes maxExportRows from the module', () => {
    expect(resolveAdminOptions(undefined, 10_000)).toEqual({
      defaultPageSize: 50,
      maxPageSize: 200,
      maxWindowMs: 366 * 86_400_000,
      maxGroups: 1000,
      maxExportRows: 10_000,
      timeoutMs: 10_000,
      creditDecimals: 6,
      maxConcurrentExports: 4
    })
    expect(DEFAULT_ADMIN_OPTIONS.maxPageSize).toBe(200)
  })

  /** A given value wins over the default, and the result is frozen. */
  it('keeps a given value and returns a frozen object', () => {
    const resolved = resolveAdminOptions({ defaultPageSize: 10, maxExportRows: 5 }, 10_000)
    expect(resolved.defaultPageSize).toBe(10)
    expect(resolved.maxExportRows).toBe(5)
    expect(Object.isFrozen(resolved)).toBe(true)
  })

  /** An empty object is the same as no options. */
  it('treats an empty object like undefined', () => {
    expect(resolveAdminOptions({}, 7)).toEqual(resolveAdminOptions(undefined, 7))
  })

  /** Each number must be a positive safe integer inside its own ceiling. */
  it.each([
    ['defaultPageSize', 0],
    ['defaultPageSize', 1.5],
    ['defaultPageSize', Number.NaN],
    ['defaultPageSize', '50'],
    ['defaultPageSize', null],
    ['maxPageSize', 1001],
    ['maxWindowMs', 0],
    ['maxWindowMs', 3_650 * 86_400_000 + 1],
    ['maxGroups', 100_001],
    ['maxExportRows', 10_000_001],
    ['timeoutMs', 0],
    ['timeoutMs', 2 ** 31],
    ['creditDecimals', -1],
    ['creditDecimals', 10],
    ['creditDecimals', 1.5],
    ['maxConcurrentExports', 0],
    ['maxConcurrentExports', 65],
    ['maxConcurrentExports', 2.5]
  ])('refuses %s = %p', (name, value) => {
    expect(reasonOf(() => resolveAdminOptions({ [name]: value }, 10_000))).toBe(
      `admin.${name} is out of range`
    )
  })

  /** The edges themselves are allowed. */
  it('accepts the edges of each range', () => {
    expect(
      resolveAdminOptions(
        {
          defaultPageSize: 1,
          maxPageSize: 1000,
          maxWindowMs: 3_650 * 86_400_000,
          maxGroups: 100_000,
          maxExportRows: 10_000_000,
          timeoutMs: 2 ** 31 - 1,
          creditDecimals: 0,
          maxConcurrentExports: 1
        },
        1
      ).creditDecimals
    ).toBe(0)
    expect(resolveAdminOptions({ maxConcurrentExports: 64 }, 1).maxConcurrentExports).toBe(64)
    expect(resolveAdminOptions({ creditDecimals: 9 }, 1).creditDecimals).toBe(9)
  })

  /** A default page larger than the largest page would refuse every read that omits `limit`. */
  it('refuses a default page size above the maximum page size', () => {
    expect(reasonOf(() => resolveAdminOptions({ defaultPageSize: 300 }, 10_000))).toBe(
      'admin.defaultPageSize is above admin.maxPageSize'
    )
    expect(reasonOf(() => resolveAdminOptions({ maxPageSize: 40 }, 10_000))).toBe(
      'admin.defaultPageSize is above admin.maxPageSize'
    )
  })

  /** A page size equal to the maximum is allowed: the refusal is for a default strictly above it. */
  it('accepts a default page size equal to the maximum page size', () => {
    expect(resolveAdminOptions({ defaultPageSize: 40, maxPageSize: 40 }, 10_000)).toMatchObject({
      defaultPageSize: 40,
      maxPageSize: 40
    })
  })

  /** A module whose own reporting limit is unusable cannot seed the export bound. */
  it('refuses an export bound the module could not give', () => {
    expect(reasonOf(() => resolveAdminOptions(undefined, 0))).toBe(
      'admin.maxExportRows is out of range'
    )
  })

  /** Unknown keys, arrays, functions and inherited keys are not options. */
  it.each([
    [{ pageSize: 5 }],
    [[]],
    [() => 1],
    ['x'],
    [5],
    [null],
    [Object.create({ maxGroups: 5 }) as object],
    [new Map()]
  ])('refuses the shape %p', (given) => {
    expect(reasonOf(() => resolveAdminOptions(given as never, 10_000))).toBe(
      'admin options must be a plain object of known keys'
    )
  })

  /** A key that only the prototype holds is not read. */
  it('ignores a value planted on Object.prototype', () => {
    Object.defineProperty(Object.prototype, 'timeoutMs', {
      value: 1,
      configurable: true,
      enumerable: false
    })
    try {
      expect(resolveAdminOptions({}, 10_000).timeoutMs).toBe(10_000)
    } finally {
      Reflect.deleteProperty(Object.prototype, 'timeoutMs')
    }
  })

  /** An object with no prototype is as plain as a literal. */
  it('accepts a null-prototype object', () => {
    const given = Object.assign(Object.create(null) as Record<string, number>, { maxGroups: 7 })
    expect(resolveAdminOptions(given, 10_000).maxGroups).toBe(7)
  })

  /** An explicit `undefined` is the same as omitting the key. */
  it('reads undefined as absent', () => {
    expect(resolveAdminOptions({ timeoutMs: undefined }, 10_000).timeoutMs).toBe(10_000)
  })
})
