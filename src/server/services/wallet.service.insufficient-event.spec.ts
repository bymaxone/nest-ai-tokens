/**
 * @fileoverview The `wallet.insufficient` event: every refusal of a debit for lack of credit announces it, with the balance and
 * the requested amount only, and a hook that fails never replaces the typed error.
 * @layer test
 */

import { InMemoryWalletStore } from '../../../test/fakes/in-memory-wallet-store'
import type { AiTokensException } from '../errors'
import { WalletService } from './wallet.service'
import type { WalletEventHooks } from './wallet.service'

const REF = { tenantId: 'tenant-1', ownerType: 'user' as const, ownerId: 'u1' }
const OPTIONS = {
  enabled: true,
  creditRateNanoUsd: 1_000_000_000n,
  overdraftNanoUsd: 0n,
  burnOrder: 'expiry' as const
}

function build(insufficient: WalletEventHooks['insufficient']): {
  service: WalletService
  granted: unknown[]
} {
  const granted: unknown[] = []
  const hooks = {
    granted: (): void => void granted.push(1),
    depleted: (): void => undefined,
    insufficient,
    audit: (): void => undefined
  } as unknown as WalletEventHooks
  return {
    service: new WalletService(
      new InMemoryWalletStore({ burnOrder: 'expiry' }),
      OPTIONS as never,
      hooks
    ),
    granted
  }
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    return ((error as AiTokensException).getResponse() as { error: { code: string } }).error.code
  }
  return 'accepted'
}

describe('WalletService — wallet.insufficient', () => {
  /** A debit past the balance announces the two amounts and nothing else. */
  it('emits the balance and the requested amount on a refused debit', async () => {
    const calls: { ref: unknown; data: unknown }[] = []
    const { service } = build((ref, data) => void calls.push({ ref, data }))
    await service.grant(REF, { amountNanoUsd: 50n, idempotencyKey: 'g1', reason: 'seed' })
    expect(
      await codeOf(service.debit(REF, { amountNanoUsd: 80n, idempotencyKey: 'd1', reason: 'over' }))
    ).toBe('AI_TOKENS_INSUFFICIENT_CREDITS')
    expect(calls).toEqual([{ ref: REF, data: { balanceNanoUsd: 50n, requestedNanoUsd: 80n } }])
  })

  /** A wallet that does not exist refuses too, with a zero balance. */
  it('emits a zero balance for a wallet that does not exist', async () => {
    const calls: unknown[] = []
    const { service } = build((_ref, data) => void calls.push(data))
    expect(
      await codeOf(service.debit(REF, { amountNanoUsd: 10n, idempotencyKey: 'd1', reason: 'x' }))
    ).toBe('AI_TOKENS_INSUFFICIENT_CREDITS')
    expect(calls).toEqual([{ balanceNanoUsd: 0n, requestedNanoUsd: 10n }])
  })

  /** A store that signals a missing wallet by throwing refuses with a zero balance; any other store failure announces nothing. */
  it.each([
    [
      'a missing wallet',
      { isWalletMissing: true },
      'AI_TOKENS_INSUFFICIENT_CREDITS',
      [{ balanceNanoUsd: 0n, requestedNanoUsd: 10n }]
    ],
    ['another store failure', new Error('store down'), 'AI_TOKENS_STORE_ERROR', []]
  ])('announces %s as the store throws it', async (_label, thrown, code, expected) => {
    const calls: unknown[] = []
    const hooks = {
      granted: (): void => undefined,
      depleted: (): void => undefined,
      insufficient: (_ref: unknown, data: unknown): void => void calls.push(data),
      audit: (): void => undefined
    } as unknown as WalletEventHooks
    const store = new InMemoryWalletStore({ burnOrder: 'expiry' })
    jest.spyOn(store, 'conditionalDebit').mockRejectedValue(thrown)
    const service = new WalletService(store, OPTIONS as never, hooks)
    expect(
      await codeOf(service.debit(REF, { amountNanoUsd: 10n, idempotencyKey: 'd1', reason: 'x' }))
    ).toBe(code)
    expect(calls).toEqual(expected)
  })

  /** A debit that succeeds announces nothing. */
  it('emits nothing for a debit the balance covers', async () => {
    const calls: unknown[] = []
    const { service } = build((_ref, data) => void calls.push(data))
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'g1', reason: 'seed' })
    await service.debit(REF, { amountNanoUsd: 40n, idempotencyKey: 'd1', reason: 'ok' })
    expect(calls).toEqual([])
  })

  /** The typed error reaches the caller even when the hook rejects or throws. */
  it.each([
    ['rejects', (): Promise<void> => Promise.reject(new Error('sink down'))],
    [
      'throws',
      (): void => {
        throw new Error('sink down')
      }
    ]
  ])('keeps the typed error when the hook %s', async (_label, hook) => {
    const { service } = build(hook)
    await service.grant(REF, { amountNanoUsd: 50n, idempotencyKey: 'g1', reason: 'seed' })
    expect(
      await codeOf(service.debit(REF, { amountNanoUsd: 80n, idempotencyKey: 'd1', reason: 'over' }))
    ).toBe('AI_TOKENS_INSUFFICIENT_CREDITS')
  })
})
