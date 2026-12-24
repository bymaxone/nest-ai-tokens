/**
 * @fileoverview The checks on the arguments only the usage reads take: the dimensions to group by, the measure to order by, the scope and
 * the filters. A bad argument is refused with the name of the argument and never changed into another.
 * @layer admin
 */

import { AI_OPERATIONS, SERVICE_TIERS } from '@bymax-one/nest-ai-tokens'
import type { MeteringScope, ReportGroupBy } from '@bymax-one/nest-ai-tokens'
import { hasOtherName, invalid, params, text } from './admin-validation'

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
export const SCOPE_TYPES: readonly MeteringScope['type'][] = ['tenant', 'team', 'user', 'key']

/** What a caller may narrow a usage read by. Every member is optional and a member that is given is applied. */
export interface UsageFilters {
  readonly feature?: string
  readonly provider?: string
  readonly model?: string
  readonly operation?: (typeof AI_OPERATIONS)[number]
  readonly serviceTier?: (typeof SERVICE_TIERS)[number]
  readonly isSystemCost?: boolean
}

/** `value` when it is one of `allowed`, or a refusal naming `argument`. */
export function oneOf<T extends string>(
  argument: string,
  value: unknown,
  allowed: readonly T[]
): T {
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
  const dimensions = Array.from(value as unknown[], (dimension) =>
    oneOf('groupBy', dimension, USAGE_DIMENSIONS)
  )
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
  if (hasOtherName(given, ['type', 'id'])) throw invalid('scope')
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
  const { feature, provider, model, operation, serviceTier, isSystemCost } = given
  if (isSystemCost !== undefined && typeof isSystemCost !== 'boolean') throw invalid('filters')
  return {
    ...(feature === undefined ? {} : { feature: text('filters', feature) }),
    ...(provider === undefined ? {} : { provider: text('filters', provider) }),
    ...(model === undefined ? {} : { model: text('filters', model) }),
    ...(operation === undefined ? {} : { operation: oneOf('filters', operation, AI_OPERATIONS) }),
    ...(serviceTier === undefined
      ? {}
      : { serviceTier: oneOf('filters', serviceTier, SERVICE_TIERS) }),
    ...(isSystemCost === undefined ? {} : { isSystemCost })
  }
}
