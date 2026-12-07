/**
 * @fileoverview What the real-transport specs share: a module with two funded tenants, a `scopeResolver` that always answers the
 * caller's, and a reading of one tenant's ledger, wallet and budget.
 * @layer test
 */

import type { DynamicModule, INestApplicationContext } from '@nestjs/common'
import * as lib from '../../src/server'
import type { MeteringContext } from '../../src/server/interfaces'
import { makeFullStore } from './full-store'

/** The tenant of the verified caller, which is what `scopeResolver` answers. */
export const CALLER = 'caller'

/** A second tenant, which no request in these specs is made for. */
export const OTHER = 'other'

/** What every account starts with. */
export const FUNDS = 1_000_000_000n

/** The cost of {@link USAGE} and of {@link ESTIMATE} at the pinned price. */
export const COST = 6_250_000n

/** A complete normalized usage (1000-in / 500-out gpt-5 chat). */
export const USAGE = {
  provider: 'openai' as const,
  model: 'gpt-5',
  operation: 'chat' as const,
  inputTokens: 1000,
  outputTokens: 500,
  cacheReadTokens: 0,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
  reasoningTokens: 0,
  audioInTokens: 0,
  audioOutTokens: 0,
  imageInTokens: 0,
  imageOutTokens: 0
}

/** The estimate the guarded handlers hold. */
export const ESTIMATE = {
  provider: 'openai' as const,
  model: 'gpt-5',
  operation: 'chat' as const,
  inputTokens: 1000,
  maxOutputTokens: 500
}

/** A tenant-scoped payer. */
export function payer(tenantId: string): Pick<MeteringContext, 'tenantId' | 'scope'> {
  return { tenantId, scope: { type: 'tenant', id: tenantId } }
}

/** The module under test, with wallets and budgets on and the caller as the resolved identity. */
export function meteringModule(): DynamicModule {
  return lib.BymaxAiTokensModule.forRoot({
    store: makeFullStore(),
    scopeResolver: () => ({ ...payer(CALLER), feature: 'chat' }),
    wallets: {},
    budgets: {}
  })
}

/** Grant both tenants a balance and a budget. */
export async function fund(app: INestApplicationContext): Promise<void> {
  for (const tenantId of [CALLER, OTHER]) {
    await app
      .get(lib.WalletService)
      .grant(
        { tenantId, ownerType: 'tenant', ownerId: tenantId },
        { amountNanoUsd: FUNDS, idempotencyKey: `grant-${tenantId}`, reason: 'seed' }
      )
    await app
      .get(lib.BudgetService)
      .upsertBudget({ ...payer(tenantId), limitNanoUsd: FUNDS, window: 'total' })
  }
}

/** One tenant's ledger statuses, wallet balance and budget spend. */
export async function account(
  app: INestApplicationContext,
  tenantId: string
): Promise<{ rows: string[]; wallet: bigint; spent: bigint }> {
  const records = await app
    .get(lib.LedgerService)
    .query({ tenantId, status: ['pending', 'posted', 'released', 'reversed'] })
  const balance = await app
    .get(lib.WalletService)
    .getBalance({ tenantId, ownerType: 'tenant', ownerId: tenantId })
  const [budget] = await app.get(lib.BudgetService).status(tenantId, payer(tenantId).scope)
  return {
    rows: records.map((record) => record.status).sort(),
    wallet: balance.nanoUsd,
    spent: budget?.spent.nanoUsd ?? -1n
  }
}

/** The reading of a tenant whose calls were each metered once, or never. */
export function metered(calls: number): { rows: string[]; wallet: bigint; spent: bigint } {
  const total = COST * BigInt(calls)
  return { rows: Array<string>(calls).fill('posted'), wallet: FUNDS - total, spent: total }
}
