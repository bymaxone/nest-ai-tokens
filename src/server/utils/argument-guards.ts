/**
 * @fileoverview The guards of the arguments a caller passes to a public method. An argument of the wrong kind (a symbol, a bigint,
 * an object where a string belongs, a string where a count belongs) reaches a template string, a `BigInt()` conversion, a
 * `JSON.stringify` or a store, and there it fails with a raw `TypeError`, `RangeError` or `SyntaxError` whose message repeats the
 * value. Each method refuses it first with the typed invalid-configuration error that names the argument and never repeats the
 * value. The checks are of type only: what a string or a count means is each method's own rule.
 * @layer server
 */

import { types } from 'node:util'
import type { MeteringScope, WalletRef } from '../../shared'
import { AiTokensException } from '../errors'
import { isDate } from '../../shared/utils/is-date'
import { isWellFormedText } from '../../shared/utils/well-formed'
import { fieldNamesOf, fieldOf } from './field-names'
import { isView } from './usage-view'
import { isCount, isNonNegativeBigint } from './numeric-guards'

/** The typed refusal of an argument, naming it and never repeating a value. */
function refused(reason: string): AiTokensException {
  return new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, { reason })
}

/**
 * The value of a field of an argument, read by its name. The field is the host's own, or one its class or prototype chain defines up to
 * the root of the chain (the `Object.prototype` of whichever realm the object comes from, which is skipped so that a key another library
 * planted there is not read as a field of the input); an accessor runs with the argument as `this`. A getter, or a Proxy trap, that throws
 * would put the host's own error, with its own text, in the caller's hands, so it is refused as an argument that cannot be read, and so
 * is a chain too long to be a class hierarchy.
 *
 * @param value The argument object.
 * @param key The field to read.
 * @param name What the refusal calls the field.
 * @returns The value of the field, or `undefined` when the object has no such field.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` naming the field when reading it throws.
 */
export function readField(value: object, key: string, name: string): unknown {
  try {
    return fieldOf(value, key, true)
  } catch {
    throw refused(`${name} could not be read`)
  }
}

/**
 * The fields of an argument object whose names the library cannot know, such as the keys of a record: its own keys, enumerable or not
 * (a field defined with `enumerable: false` is read by name by the services, so it is a field), and the accessors and data its class or
 * prototype chain defines up to the root of the chain. A Proxy whose trap throws would put the host's own error in the caller's hands,
 * so it is refused as an argument that cannot be read.
 *
 * @param value The argument object.
 * @param name What the refusal calls the object.
 * @returns The names of the fields.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` naming the object when listing its fields throws.
 */
export function keysOf(value: object, name: string): string[] {
  try {
    return fieldNamesOf(value, true)
  } catch {
    throw refused(`${name} could not be read`)
  }
}

/** A key that can be written in a refusal as it is: letters, digits and underscores, starting with a letter, of a bounded length. */
const PLAIN_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/

/**
 * How a key of the host's object is written in a refusal. A key is the host's, or an end user's through the host, so it can hold line
 * breaks, control or bidirectional characters, or be of any length: only a plain key is written, and every other one is a fixed marker.
 *
 * @param key A key of an object the host supplied.
 * @returns The key, or `<key>`.
 */
export function labelOf(key: string): string {
  return PLAIN_KEY.test(key) ? key : '<key>'
}

/** The deepest nesting of lists and objects read from an argument: a longer one is a cycle or not an argument. */
const MAX_NESTING = 8

/** The deepest nesting read from the open fields of a usage: a provider's own response, kept as audit data, is nested deeper than an argument. */
export const MAX_USAGE_NESTING = 64

/** The longest list, and the most keys of one object, read from an argument. */
const MAX_LIST_LENGTH = 100_000

/** The most lists and objects one call copies, a shared one each time it is reached; each costs the reads of its keys. */
const MAX_CONTAINERS = 10_000

/** The most values one call reaches, counting every one each time it is reached. */
const MAX_VISITS = 1_000_000

/** What the reads of one call have used up: the lists and objects being copied above the value, and the containers and values reached. */
export interface Visit {
  readonly path: Set<object>
  containers: number
  visits: number
}

/**
 * The accounts of a new call, shared by every field and every argument that call reads, so that the budgets bound the call and not each
 * of its fields.
 *
 * @returns The accounts, with nothing used up.
 */
export function newVisit(): Visit {
  return { path: new Set<object>(), containers: 0, visits: 0 }
}

/**
 * A copy of the open map or the list an argument holds, read once, all the way down: a list or an object nested in it is copied element
 * by element through {@link readField}, so a Proxy list whose `get` or `length` throws, or a nested getter that answers once, cannot fail
 * the call after it has begun. A primitive, a date, a function and a view of an `ArrayBuffer` (a `Buffer`, a typed array) are returned as
 * they are; an object is copied to one with no prototype. The keys of an object are listed, so an object whose key list is empty and
 * that is a Proxy is refused: it answers by its `get` trap for names the library cannot know, and an empty copy would drop what it holds.
 * A value that contains itself is refused, and so is a call that reaches more than a million values or copies more than ten thousand
 * lists and objects, a shared one each time it is reached.
 *
 * @param value The value to copy.
 * @param name What the refusal calls the value.
 * @param depth How deep in the argument the value is, counted from the argument itself as 0.
 * @param limit The depth at which a nested value is refused.
 * @param visit What the call has used up, shared by every value it reads.
 * @returns The copy.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` naming the value when it cannot be read, contains itself, is a Proxy that lists no key, is nested too deep, is too long or is too large.
 */
export function readDeep(
  value: unknown,
  name: string,
  depth: number,
  limit = MAX_NESTING,
  visit = newVisit()
): unknown {
  visit.visits += 1
  if (visit.visits > MAX_VISITS) throw refused(`${name} could not be read`)
  if (typeof value !== 'object' || value === null || ArrayBuffer.isView(value)) return value
  if (visit.path.has(value)) throw refused(`${name} could not be read`)
  if (isDate(value)) return value
  visit.containers += 1
  if (visit.containers > MAX_CONTAINERS || depth >= limit)
    throw refused(`${name} could not be read`)
  visit.path.add(value)
  try {
    if (Array.isArray(value)) return readList(value, name, depth, limit, visit)
    return readRecord(value, name, depth, limit, visit)
  } finally {
    visit.path.delete(value)
  }
}

/** The copy of a list: its length is read once, then each element in index order. */
function readList(
  value: unknown[],
  name: string,
  depth: number,
  limit: number,
  visit: Visit
): unknown[] {
  const length = readField(value, 'length', name)
  if (
    typeof length !== 'number' ||
    !Number.isSafeInteger(length) ||
    length < 0 ||
    length > MAX_LIST_LENGTH
  )
    throw refused(`${name} could not be read`)
  return Array.from({ length }, (_, index) =>
    readDeep(
      readField(value, String(index), `${name}[${String(index)}]`),
      `${name}[${String(index)}]`,
      depth + 1,
      limit,
      visit
    )
  )
}

/** The copy of an object: its keys are listed once, then each field is read in key order. */
function readRecord(
  value: object,
  name: string,
  depth: number,
  limit: number,
  visit: Visit
): Record<string, unknown> {
  const keys = keysOf(value, name)
  if (
    keys.length > MAX_LIST_LENGTH ||
    (keys.length === 0 && types.isProxy(value) && !isView(value))
  )
    throw refused(`${name} could not be read`)
  const copy = Object.create(null) as Record<string, unknown>
  for (const key of keys) {
    copy[key] = readDeep(
      readField(value, key, `${name}.${labelOf(key)}`),
      `${name}.${labelOf(key)}`,
      depth + 1,
      limit,
      visit
    )
  }
  return copy
}

/** Whether a value is a plain object: an object that is neither `null` nor an array. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Throw unless `value` is an object (not `null`, not an array).
 *
 * @param name The argument the reason names.
 * @param value What the caller passed.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when it is not an object.
 */
export function assertObject(
  name: string,
  value: unknown
): asserts value is Record<string, unknown> {
  if (!isPlainObject(value)) throw refused(`${name} must be an object`)
}

/**
 * The most UTF-16 units a text of a record may have, the same bound as an identifier a read accepts. A usage summary groups by at most
 * two dimensions and pages by a cursor of at most 4096 characters that carries the key of the last group: two texts of this length, at
 * the three UTF-8 bytes a unit takes at most, fit it with room to spare, while a text with control characters (six bytes a unit once
 * written as JSON) would not, which is why those are refused too.
 */
export const MAX_RECORD_TEXT_LENGTH = 256

/** Any control character: a C0 or C1 control, NUL and DEL included. */
const CONTROL_CHARACTER = /\p{Cc}/u

/**
 * Throw unless `value` is a string.
 *
 * @param name The argument the reason names.
 * @param value What the caller passed.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when it is not a string.
 */
export function assertText(name: string, value: unknown): asserts value is string {
  if (typeof value !== 'string') throw refused(`${name} must be a string`)
  // A NUL character is a string a text column of PostgreSQL cannot hold, so it is refused here, naming the argument, and not by the store.
  if (value.includes('\u0000')) throw refused(`${name} must not contain a NUL character`)
  // UTF-8 writes a lone surrogate as U+FFFD, so two ids that differ only in one would reach the same hash, lock, key or unique column.
  if (!isWellFormedText(value)) throw refused(`${name} must be well-formed UTF-16`)
}

/**
 * Throw unless `value` is a string a record may be written under: well-formed, of at most {@link MAX_RECORD_TEXT_LENGTH} UTF-16 units
 * and without a control character. The text is a key a summary groups by and a cursor carries, so it is bounded where it is written.
 *
 * @param name The argument the reason names.
 * @param value What the caller passed.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` naming the argument and the bound, and never the value.
 */
export function assertRecordText(name: string, value: unknown): asserts value is string {
  assertText(name, value)
  if (value.length > MAX_RECORD_TEXT_LENGTH)
    throw refused(`${name} must be at most ${String(MAX_RECORD_TEXT_LENGTH)} characters`)
  if (CONTROL_CHARACTER.test(value)) throw refused(`${name} must not contain a control character`)
}

/**
 * Throw unless `value`, when given, is a string; `undefined` is the default and passes.
 *
 * @param name The argument the reason names.
 * @param value What the caller passed, or `undefined`.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when it is given and is not a string.
 */
export function assertOptionalText(
  name: string,
  value: unknown
): asserts value is string | undefined {
  if (value !== undefined) assertText(name, value)
}

/**
 * Throw unless `value`, when given, is a bigint from 0 to 2^63 - 1; `undefined` is the default and passes.
 *
 * @param name The argument the reason names.
 * @param value What the caller passed, or `undefined`.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when it is given and is not a bigint from 0 to 2^63 - 1.
 */
export function assertOptionalAmount(
  name: string,
  value: unknown
): asserts value is bigint | undefined {
  if (value !== undefined && !isNonNegativeBigint(value))
    throw refused(`${name} must be a bigint from 0 to 9223372036854775807`)
}

/**
 * Throw unless every value is a string, naming the first that is not by its key.
 *
 * @param values The arguments by name.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` naming the first argument that is not a string.
 */
export function assertTexts(values: Readonly<Record<string, unknown>>): void {
  for (const [name, value] of Object.entries(values)) assertText(name, value)
}

/**
 * Throw unless `tenantId` is a non-empty string, so a plain-JavaScript caller never reaches the store with a coerced key.
 *
 * @param tenantId What the caller passed.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when it is not a non-empty string.
 */
export function assertTenant(tenantId: unknown): asserts tenantId is string {
  if (typeof tenantId !== 'string' || tenantId === '')
    throw refused('tenantId must be a non-empty string')
  assertText('tenantId', tenantId)
}

/**
 * Throw unless `value`, a snapshot of a budget definition, has a scope, and an id and features that are text when given.
 *
 * @param value What the caller passed.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` naming the first field that is not valid.
 */
export function assertBudgetShape(value: Record<string, unknown>): void {
  assertScope('scope', value.scope)
  assertOptionalText('id', value.id)
  if (value.features !== undefined) assertTextList('features', value.features)
}

/**
 * Throw unless `value` is a list of strings.
 *
 * @param name The argument the reason names.
 * @param value What the caller passed.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when it is not an array or an element is not a string.
 */
export function assertTextList(name: string, value: unknown): asserts value is string[] {
  if (!Array.isArray(value) || !(value as unknown[]).every((item) => typeof item === 'string'))
    throw refused(`${name} must be a list of strings`)
  for (const [index, item] of (value as string[]).entries())
    assertText(`${name}[${String(index)}]`, item)
}

/** The fields of a read filter this guard reads; a filter type that holds more is accepted as it is. */
type ReadFilterFields = Partial<
  Record<
    | 'tenantId'
    | 'scope'
    | 'beneficiary'
    | 'features'
    | 'tags'
    | 'feature'
    | 'model'
    | 'systemCostCategory',
    unknown
  >
>

/** The scopes a read filter can match on. */
const FILTER_SCOPES = ['scope', 'beneficiary'] as const
/** The lists of text a read filter can match on. */
const FILTER_TEXT_LISTS = ['features', 'tags'] as const
/** The single texts a read filter can match on. */
const FILTER_TEXTS = ['feature', 'model', 'systemCostCategory'] as const

/**
 * Throw unless the tenant, the scopes and the texts a read filter matches on are text with no NUL and no lone surrogate. A filter
 * that held one would match the rows of an id written with U+FFFD, since UTF-8 writes a lone surrogate as that character.
 *
 * @param filter A copy of the caller's filter, read by field name; a field it does not hold is not checked.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` naming the first field that is not valid.
 */
export function assertReadFilter(filter: ReadFilterFields): void {
  assertText('tenantId', filter.tenantId)
  for (const field of FILTER_SCOPES) {
    if (filter[field] !== undefined) assertScope(`filter.${field}`, filter[field])
  }
  for (const field of FILTER_TEXT_LISTS) {
    if (filter[field] !== undefined) assertTextList(`filter.${field}`, filter[field])
  }
  for (const field of FILTER_TEXTS) assertOptionalText(`filter.${field}`, filter[field])
}

/**
 * Throw unless `value` is a hold: an object whose `id` is a string. Only the id is read.
 *
 * @param value What the caller passed.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when it is not a hold.
 */
export function assertHold(value: unknown): void {
  assertObject('hold', value)
  assertText('hold.id', value.id)
}

/**
 * Throw unless `value` is a whole number of 0 or more.
 *
 * @param name The argument the reason names.
 * @param value What the caller passed.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when it is not a count.
 */
export function assertCount(name: string, value: unknown): asserts value is number {
  if (!isCount(value)) throw refused(`${name} must be a whole number of 0 or more`)
}

/**
 * Throw unless `value`, when given, is a whole number of 0 or more; `undefined` is the default and passes.
 *
 * @param name The argument the reason names.
 * @param value What the caller passed, or `undefined`.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when it is given and is not a count.
 */
export function assertOptionalCount(
  name: string,
  value: unknown
): asserts value is number | undefined {
  if (value !== undefined) assertCount(name, value)
}

/**
 * Throw unless `value` is a scope: an object whose `type` and `id` are strings.
 *
 * @param name The argument the reason names.
 * @param value What the caller passed.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when it is not a scope.
 */
export function assertScope(name: string, value: unknown): void {
  assertObject(name, value)
  assertText(`${name}.type`, value.type)
  assertText(`${name}.id`, value.id)
}

/**
 * Throw unless `value` is the reference of a wallet: an object whose `tenantId`, `ownerType` and `ownerId` are strings. The owner type
 * is any string here, so that a wallet stored under another one can still be read and given its money back; {@link assertOwnerType} is
 * what every other operation adds.
 *
 * @param value What the caller passed.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when it is not a wallet reference.
 */
export function assertWalletRef(value: unknown): asserts value is WalletRef {
  assertObject('wallet', value)
  assertText('wallet.tenantId', value.tenantId)
  assertText('wallet.ownerType', value.ownerType)
  assertText('wallet.ownerId', value.ownerId)
}

/** The owner types a wallet can have; the record type makes the list follow {@link WalletRef}. */
const OWNER_TYPES: Record<WalletRef['ownerType'], true> = { tenant: true, team: true, user: true }

/** The types a payer scope can have; the record type makes the list follow {@link MeteringScope}. */
const SCOPE_TYPES: Record<MeteringScope['type'], true> = { ...OWNER_TYPES, key: true }

/**
 * Throw unless a wallet reference names a tenant, a team or a user.
 *
 * @param ownerType The owner type of a reference {@link assertWalletRef} accepted.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` for any other type.
 */
export function assertOwnerType(ownerType: string): void {
  if (!Object.hasOwn(OWNER_TYPES, ownerType))
    throw refused('wallet.ownerType must be one of tenant, team or user')
}

/**
 * Throw unless `value` is a scope whose `type` and `id` are texts a record may be written under.
 *
 * @param name The argument the reason names.
 * @param value What the caller passed.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when it is not a scope or a text is refused by {@link assertRecordText}.
 */
export function assertRecordScope(name: string, value: unknown): void {
  assertObject(name, value)
  assertRecordText(`${name}.type`, value.type)
  assertRecordText(`${name}.id`, value.id)
}

/**
 * Throw unless the payer scope of a new operation is of a known type. Capture, release and reverse do not call it, so that a record
 * already stored under another type stays drainable.
 *
 * @param name The argument the reason names.
 * @param type The type of a scope {@link assertScope} accepted.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` for any other type.
 */
export function assertScopeType(name: string, type: string): void {
  if (!Object.hasOwn(SCOPE_TYPES, type))
    throw refused(`${name}.type must be one of tenant, team, user or key`)
}

/** The optional text fields of a metering context. */
const CONTEXT_TEXT_FIELDS = ['requestedBy', 'idempotencyKey', 'correlationId'] as const

/** The optional fields of a metering context a record keeps as a text a summary groups by. */
const CONTEXT_GROUPED_FIELDS = ['baseModel', 'systemCostCategory'] as const

/**
 * Throw unless `value` names who pays for a metered call: a `tenantId` that is a string and a `scope` that is a scope.
 *
 * @param value The context, or the caller of a hold, that carries both.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` naming the first field that is not valid.
 */
export function assertPayer(value: { tenantId?: unknown; scope?: unknown }): void {
  assertText('context.tenantId', value.tenantId)
  assertScope('context.scope', value.scope)
}

/**
 * Throw unless every text of a metering context that a usage record keeps and a summary groups by is within the record bound.
 *
 * @param value A metering context whose scope is already known to be a scope.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` naming the first text over the bound or holding a control character.
 */
export function assertRecordContextTexts(value: Record<string, unknown>): void {
  assertRecordScope('context.scope', value.scope)
  if (value.beneficiary !== undefined) assertRecordScope('context.beneficiary', value.beneficiary)
  assertRecordText('context.feature', value.feature)
  for (const field of CONTEXT_GROUPED_FIELDS) {
    if (value[field] !== undefined) assertRecordText(`context.${field}`, value[field])
  }
}

/**
 * Throw unless the provider of a preset is a text a record may be written under: a host's own preset names the provider its records
 * carry, so an id the bound refuses is refused where the preset is given and not after the call it would have metered.
 *
 * @param name The argument the reason names.
 * @param preset What the caller passed as a preset.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` naming the argument and the bound, and never the value.
 */
export function assertRecordPreset(name: string, preset: unknown): void {
  assertRecordText(
    `${name}.provider`,
    (preset as { provider?: unknown } | null | undefined)?.provider
  )
}

/**
 * Throw unless `value` is a metering context whose identifying fields are strings and whose scopes are scopes.
 *
 * @param value What the caller passed.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` naming the first field that is not valid.
 */
export function assertMeteringContext(value: unknown): void {
  assertObject('context', value)
  assertPayer(value)
  assertRecordContextTexts(value)
  for (const field of CONTEXT_TEXT_FIELDS) assertOptionalText(`context.${field}`, value[field])
  if (value.extraUnits !== undefined) assertUnitCounts(value.extraUnits)
}

/**
 * Throw unless the tool units a host puts on a call are a map of whole numbers from 0 to the largest safe integer: each is rated like a
 * token, so a negative one would credit the wallet and a fraction or a number past the safe range cannot be priced.
 *
 * @param value The `extraUnits` of a metering context.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` when it is not an object, `AI_TOKENS_USAGE_MALFORMED` naming the first unit that is not a count.
 */
function assertUnitCounts(value: unknown): void {
  assertObject('context.extraUnits', value)
  for (const [unit, count] of Object.entries(value)) {
    if (isCount(count)) continue
    throw new AiTokensException('AI_TOKENS_USAGE_MALFORMED', undefined, {
      reason: `context.extraUnits.${labelOf(unit)} must be a whole number from 0 to the largest safe integer`
    })
  }
}

/**
 * Throw unless `value` is the input of a cost estimate: the identity of the call is text, the token counts are whole numbers, and the
 * optional feature and scope are what they should be. The optional tier is checked where the rate is resolved.
 *
 * @param value What the caller passed.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_CONFIG` naming the first field that is not valid.
 */
export function assertEstimateCostInput(value: unknown): void {
  assertObject('input', value)
  for (const field of ['provider', 'model', 'operation'] as const) assertText(field, value[field])
  assertOptionalText('feature', value.feature)
  if (value.scope !== undefined) assertScope('scope', value.scope)
  assertCount('inputTokens', value.inputTokens)
  assertCount('maxOutputTokens', value.maxOutputTokens)
}
