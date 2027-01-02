/**
 * @fileoverview The manager name a call may carry and what a refused one says: a name of 1 to 64 characters of letters, digits and
 * `.`, `_`, `:`, `-`, a refusal that names the field and says what is allowed, and the refusal of a store that cannot check one.
 * @layer test
 */

import { callerRefusalArgument } from '../../shared/utils/caller-refusal'
import { managerNotSupported, readManager, readManagerOption } from './budget-manager'

function reasonOf(error: unknown): unknown {
  return (error as { getResponse(): { error: { details: { reason: unknown } } } }).getResponse()
    .error.details.reason
}

function codeOf(error: unknown): string {
  return (error as { getResponse(): { error: { code: string } } }).getResponse().error.code
}

function refusal(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected a refusal')
}

describe('readManager', () => {
  it('answers a name of the allowed characters and length, and undefined for none', () => {
    expect(readManager(undefined)).toBeUndefined()
    expect(readManager('platform')).toBe('platform')
    expect(readManager('a.b_c:d-E9')).toBe('a.b_c:d-E9')
    expect(readManager('x'.repeat(64))).toBe('x'.repeat(64))
  })

  it.each([
    ['', 'empty'],
    ['x'.repeat(65), 'long'],
    ['bad name', 'space'],
    [1, 'number'],
    [null, 'null']
  ])('refuses %p (%s), naming the field and what is allowed', (value: unknown, _label: string) => {
    const error = refusal(() => readManager(value))
    expect(codeOf(error)).toBe('AI_TOKENS_INVALID_CONFIG')
    expect(reasonOf(error)).toBe(
      'managedBy must be 1 to 64 characters of letters, digits, ".", "_", ":" and "-"'
    )
    expect(callerRefusalArgument(error)).toBe('managedBy')
  })
})

describe('readManagerOption', () => {
  it('reads the manager from the options, and names options.managedBy when the field cannot be read', () => {
    expect(readManagerOption(undefined)).toBeUndefined()
    expect(readManagerOption({})).toBeUndefined()
    expect(readManagerOption({ managedBy: 'platform' })).toBe('platform')
    expect(() => readManagerOption({ managedBy: 'bad name' })).toThrow()
  })

  it('names options.managedBy when reading the field throws', () => {
    const options = {
      get managedBy(): string {
        throw new Error('host failure')
      }
    }
    const error = refusal(() => readManagerOption(options))
    expect(reasonOf(error)).toBe('options.managedBy could not be read')
  })
})

describe('managerNotSupported', () => {
  it('names the method the store lacks', () => {
    const error = managerNotSupported('rotate')
    expect(codeOf(error)).toBe('AI_TOKENS_NOT_SUPPORTED')
    expect(reasonOf(error)).toBe(
      'the budget store does not implement rotate, so a call that names a manager cannot be checked'
    )
  })
})
