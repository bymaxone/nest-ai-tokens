/**
 * @fileoverview The internal mark on a refusal that the caller's own value caused: it is read back, it is not enumerable, it is in no JSON,
 * and a value that is not an object, or a mark that is not text, reads as no mark.
 * @layer test
 */

import { callerRefusalArgument, markCallerRefusal } from './caller-refusal'

describe('caller refusal mark', () => {
  it('reads back the argument and returns the same object', () => {
    const error = new Error('x')
    expect(markCallerRefusal(error, 'limit')).toBe(error)
    expect(callerRefusalArgument(error)).toBe('limit')
  })

  it('is in no key, no JSON and no own string property', () => {
    const error = markCallerRefusal(new Error('x'), 'limit')
    expect(Object.keys(error)).toEqual([])
    expect(JSON.stringify(error)).toBe('{}')
    expect(Object.getOwnPropertySymbols(error)).toHaveLength(1)
  })

  it('reads an unmarked error, a non-object and a non-text mark as no mark', () => {
    expect(callerRefusalArgument(new Error('x'))).toBeUndefined()
    expect(callerRefusalArgument(undefined)).toBeUndefined()
    expect(callerRefusalArgument(null)).toBeUndefined()
    expect(callerRefusalArgument('limit')).toBeUndefined()
    const odd = {}
    Object.defineProperty(odd, Symbol.for('@bymax-one/nest-ai-tokens/caller-refusal'), { value: 3 })
    expect(callerRefusalArgument(odd)).toBeUndefined()
  })
})
