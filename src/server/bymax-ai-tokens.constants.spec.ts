/**
 * @fileoverview The injection tokens of the module are distinct symbols.
 * @layer server
 */

import * as tokens from './bymax-ai-tokens.constants'

describe('injection tokens', () => {
  /** All thirteen DI tokens are unique symbols so no two ports collide. */
  it('exports thirteen distinct symbols', () => {
    const values = Object.values(tokens)
    expect(values).toHaveLength(13)
    for (const value of values) expect(typeof value).toBe('symbol')
    expect(new Set(values).size).toBe(values.length)
  })

  /** The name of the audit token of the admin subpath is part of the public surface. */
  it('names the audit token of the admin subpath', () => {
    expect(tokens.BYMAX_AI_TOKENS_ADMIN_AUDIT.toString()).toBe(
      'Symbol(BYMAX_AI_TOKENS_ADMIN_AUDIT)'
    )
  })

  /** The primary options token is present. */
  it('includes the resolved-options token', () => {
    expect(tokens.BYMAX_AI_TOKENS_OPTIONS.toString()).toBe('Symbol(BYMAX_AI_TOKENS_OPTIONS)')
  })
})
