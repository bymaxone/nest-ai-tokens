/**
 * @fileoverview The options of the admin reads: their types, defaults and bounds, and the one function that turns what a host gave
 * into the frozen, fully-resolved object every read uses. A bad value is refused at boot with `AI_TOKENS_INVALID_CONFIG`, never
 * clamped, so a host learns of a typo when the module starts and not when a read first fails.
 * @layer admin
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'

/** The largest delay a timer takes: a larger one fires at once, so a timeout above it would not wait at all. */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

/** One day, in milliseconds. */
const DAY_MS = 86_400_000

/** Options of the admin reads; every member is optional. */
export interface AiTokensAdminOptions {
  /** Page size when a read omits `limit`. Default 50. */
  defaultPageSize?: number | undefined
  /** The largest `limit` a read accepts; a larger one is refused, never clamped. Default 200, at most 1000. */
  maxPageSize?: number | undefined
  /** Ceiling of `to - from` on a windowed read, in milliseconds. Default 366 days, at most 3650 days. */
  maxWindowMs?: number | undefined
  /** Ceiling of the groups one usage summary scans. Default 1000, at most 100000. */
  maxGroups?: number | undefined
  /** Ceiling of the rows of an export. Default: the module's `reporting.maxExportRows`; at most 10000000. */
  maxExportRows?: number | undefined
  /** Bound of one read, in milliseconds, at most 2147483647. Default 10000. A caller's `AbortSignal` is honoured too. */
  timeoutMs?: number | undefined
  /** Fractional digits of every `…Credits` string, 0 to 9. Default 6. */
  creditDecimals?: number | undefined
  /** Exports one admin instance holds at once, a wallet and a usage export alike, 1 to 64. The next one is refused with `AI_TOKENS_EXPORT_BUSY`. Default 4. */
  maxConcurrentExports?: number | undefined
}

/** The options after defaults and validation: every member present. */
export type ResolvedAdminOptions = Readonly<Record<keyof AiTokensAdminOptions, number>>

/** Defaults of every option except `maxExportRows`, which follows the module. */
export const DEFAULT_ADMIN_OPTIONS = Object.freeze({
  defaultPageSize: 50,
  maxPageSize: 200,
  maxWindowMs: 366 * DAY_MS,
  maxGroups: 1000,
  timeoutMs: 10_000,
  creditDecimals: 6,
  maxConcurrentExports: 4
})

/** The inclusive `[min, max]` range of each option. */
const RANGES: Readonly<Record<keyof AiTokensAdminOptions, readonly [number, number]>> = {
  defaultPageSize: [1, 1000],
  maxPageSize: [1, 1000],
  maxWindowMs: [1, 3650 * DAY_MS],
  maxGroups: [1, 100_000],
  maxExportRows: [1, 10_000_000],
  timeoutMs: [1, MAX_TIMER_DELAY_MS],
  creditDecimals: [0, 9],
  maxConcurrentExports: [1, 64]
}

/** The option names, in the order they are checked. */
const NAMES = Object.keys(RANGES) as (keyof AiTokensAdminOptions)[]

/** The invalid-config exception, carrying only a fixed reason. */
function refuse(reason: string): AiTokensException {
  return new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, { reason })
}

/** Whether `value` is an object literal or a null-prototype object. */
function isPlain(value: unknown): value is Record<string, unknown> {
  if (value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** One option read from its own property only, so a value planted on a prototype is never seen. */
function ownValue(given: Record<string, unknown>, name: string): unknown {
  return Object.hasOwn(given, name) ? given[name] : undefined
}

/** `value` when it is an integer inside the range of `name`, else a refusal. */
function inRange(name: keyof AiTokensAdminOptions, value: unknown): number {
  const [min, max] = RANGES[name]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw refuse(`admin.${name} is out of range`)
  }
  return value
}

/**
 * Validate the options a host gave and fill what it left out.
 *
 * @param given The host's options, or `undefined` for none.
 * @param moduleMaxExportRows The module's own `reporting.maxExportRows`, the default of `maxExportRows`.
 * @param extraKeys Keys the caller owns and may leave in the object; they are allowed but never read as options.
 * @returns The frozen, fully-resolved options.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` for a value outside its range, a default page above the maximum page,
 * or anything but a plain object of known keys.
 */
export function resolveAdminOptions(
  given: AiTokensAdminOptions | undefined,
  moduleMaxExportRows: number,
  extraKeys?: readonly string[]
): ResolvedAdminOptions {
  const source: Record<string, unknown> =
    given === undefined ? {} : (given as Record<string, unknown>)
  const isKnown = (key: string): boolean =>
    NAMES.includes(key as never) || extraKeys?.includes(key) === true
  if (!isPlain(source) || !Object.keys(source).every(isKnown)) {
    throw refuse('admin options must be a plain object of known keys')
  }
  const defaults: Record<keyof AiTokensAdminOptions, number> = {
    ...DEFAULT_ADMIN_OPTIONS,
    maxExportRows: moduleMaxExportRows
  }
  const resolved = Object.fromEntries(
    NAMES.map((name) => {
      const value = ownValue(source, name)
      return [name, inRange(name, value === undefined ? defaults[name] : value)]
    })
  ) as Record<keyof AiTokensAdminOptions, number>
  if (resolved.defaultPageSize > resolved.maxPageSize) {
    throw refuse('admin.defaultPageSize is above admin.maxPageSize')
  }
  return Object.freeze(resolved)
}
