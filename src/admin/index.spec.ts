/**
 * @fileoverview The `./admin` entry point exposes exactly the module, the two services and the options token, under its published name.
 * @layer test
 */

import * as admin from '@bymax-one/nest-ai-tokens/admin'

describe('the ./admin entry point', () => {
  /** A new runtime export is a decision, so the list is pinned. */
  it('exports the module, the two services and the options token', () => {
    expect(Object.keys(admin).sort()).toEqual([
      'AiTokensAdminActionsService',
      'AiTokensAdminService',
      'BYMAX_AI_TOKENS_ADMIN_OPTIONS',
      'BymaxAiTokensAdminModule'
    ])
  })

  /** Each name resolves to the thing it names, not to a placeholder. */
  it('resolves each name to a defined value', () => {
    expect(admin.AiTokensAdminService).toBeDefined()
    expect(admin.AiTokensAdminActionsService).toBeDefined()
    expect(typeof admin.BYMAX_AI_TOKENS_ADMIN_OPTIONS).toBe('symbol')
    expect(admin.BymaxAiTokensAdminModule).toBeDefined()
  })
})
