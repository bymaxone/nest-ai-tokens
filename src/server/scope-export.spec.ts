/**
 * @fileoverview The main barrel hands out the scope-to-wallet mapping the metering path uses, so a read layer resolves a wallet the
 * same way and does not copy it.
 * @layer test
 */

import { scopeToWalletRef } from '@bymax-one/nest-ai-tokens'
import type { ResolvedAiTokensOptions } from '@bymax-one/nest-ai-tokens'

describe('scopeToWalletRef from the barrel', () => {
  /** The scope type and id become the wallet owner. */
  it('maps a scope onto the wallet owner of the tenant', () => {
    expect(scopeToWalletRef('t1', { type: 'user', id: 'u1' })).toEqual({
      tenantId: 't1',
      ownerType: 'user',
      ownerId: 'u1'
    })
  })

  /** The resolved-options type is importable from the barrel. */
  it('exposes the resolved options type', () => {
    const read = (o: ResolvedAiTokensOptions): string => o.currency
    expect(typeof read).toBe('function')
  })
})
