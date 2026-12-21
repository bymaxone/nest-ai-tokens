/**
 * @fileoverview The checks on the arguments only the usage reads take: the dimensions to group by, the measure to order by, the scope and
 * the filters. A bad argument is refused with the name of the argument and never changed into another.
 * @layer admin
 */

import { AI_OPERATIONS, SERVICE_TIERS } from '@bymax-one/nest-ai-tokens'
import type { MeteringScope, ReportGroupBy } from '@bymax-one/nest-ai-tokens'
import { invalid, MAX_TEXT_LENGTH, params, text } from './admin-validation'

/** The dimensions a caller may group usage by. */
export const USAGE_DIMENSIONS = [
  'feature',
  'model',
  'provider',
  'operation',
  'scope',
  'day',
  'month'
] as const satisfies readonly ReportGroupBy[]

/** One dimension a caller may group usage by. */
export type UsageDimension = (typeof USAGE_DIMENSIONS)[number]

/** The measures a summary may be ordered by, largest first. */
export const USAGE_MEASURES = ['billedCost', 'calls', 'totalTokens'] as const

/** One measure a summary may be ordered by. */
export type UsageMeasure = (typeof USAGE_MEASURES)[number]

/** The most dimensions one summary groups by. */
const MAX_DIMENSIONS = 2

/** The scope kinds a record may be billed to. */
const SCOPE_TYPES: readonly MeteringScope['type'][] = ['tenant', 'team', 'user', 'key']

/** The longest key of a scope group, `type:id`: the longest scope kind, a colon and an id of at most {@link MAX_TEXT_LENGTH}. */
export const MAX_SCOPE_KEY_LENGTH =
  Math.max(...SCOPE_TYPES.map((type) => type.length)) + 1 + MAX_TEXT_LENGTH

/** What a caller may narrow a usage read by. Every member is optional and a member that is given is applied. */
export interface UsageFilters {
  readonly feature?: string
  readonly provider?: string
  readonly model?: string
  readonly operation?: (typeof AI_OPERATIONS)[number]
  readonly serviceTier?: (typeof SERVICE_TIERS)[number]
  readonly isSystemCost?: boolean
}

function oneOf<T extends string>(argument: string, value: unknown, allowed: readonly T[]): T {
  const found = allowed.find((candidate) => candidate === value)
  if (found === undefined) throw invalid(argument)
  return found
}

/**
 * The dimensions to group by: one or two, each named once.
 *
 * @param value What the caller gave.
 * @returns The dimensions, in the order given.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `groupBy`.
 */
export function groupBy(value: unknown): UsageDimension[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_DIMENSIONS) {
    throw invalid('groupBy')
  }
  const dimensions = value.map((dimension) => oneOf('groupBy', dimension, USAGE_DIMENSIONS))
  if (new Set(dimensions).size !== dimensions.length) throw invalid('groupBy')
  return dimensions
}

/**
 * The measure a summary is ordered by.
 *
 * @param value What the caller gave; `billedCost` when it is absent.
 * @returns The measure.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `orderBy`.
 */
export function orderBy(value: unknown): UsageMeasure {
  return value === undefined ? 'billedCost' : oneOf('orderBy', value, USAGE_MEASURES)
}

/**
 * The scope a read is narrowed to.
 *
 * @param value What the caller gave, or `undefined` for every scope of the tenant.
 * @returns The scope, as a new object; `undefined` when none was given.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `scope`.
 */
export function usageScope(value: unknown): MeteringScope | undefined {
  if (value === undefined) return undefined
  const given = params(value)
  const type = oneOf('scope', given.type, SCOPE_TYPES)
  return { type, id: text('scope', given.id) }
}

const FILTER_KEYS: readonly string[] = [
  'feature',
  'provider',
  'model',
  'operation',
  'serviceTier',
  'isSystemCost'
]

/**
 * The filters of a read. A name that is not a filter is refused, so that a typo never reads as no filter.
 *
 * @param value What the caller gave, or `undefined` for none.
 * @returns The filters, as a new object.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `filters`.
 */
export function usageFilters(value: unknown): UsageFilters {
  if (value === undefined) return {}
  const given = params(value)
  if (Object.keys(given).some((key) => !FILTER_KEYS.includes(key))) throw invalid('filters')
  const isSystemCost = given.isSystemCost
  if (isSystemCost !== undefined && typeof isSystemCost !== 'boolean') throw invalid('filters')
  return {
    ...(given.feature === undefined ? {} : { feature: text('filters', given.feature) }),
    ...(given.provider === undefined ? {} : { provider: text('filters', given.provider) }),
    ...(given.model === undefined ? {} : { model: text('filters', given.model) }),
    ...(given.operation === undefined
      ? {}
      : { operation: oneOf('filters', given.operation, AI_OPERATIONS) }),
    ...(given.serviceTier === undefined
      ? {}
      : { serviceTier: oneOf('filters', given.serviceTier, SERVICE_TIERS) }),
    ...(isSystemCost === undefined ? {} : { isSystemCost })
  }
}
