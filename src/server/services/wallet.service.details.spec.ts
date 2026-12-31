/**
 * @fileoverview What `WalletService` hands to the host beyond the error code: the details of its refusals, the audit
 * payloads of its writes and the shape of the granted event.
 * @layer test
 */

import type { WalletRef } from '../../shared'
import type { AiTokensException } from '../errors'
import { InMemoryWalletStore, WalletMissingError } from '../../../test/fakes/in-memory-wallet-store'
import { LedgerIdempotencyConflict } from './ledger-idempotency-conflict'
import { WalletService, type WalletEventHooks } from './wallet.service'
import { defined } from '../../../test/fakes/defined'

const REF: WalletRef = { tenantId: 't1', ownerType: 'user', ownerId: 'u1' }
const OPTIONS = {
  enabled: true as const,
  creditRateNanoUsd: 1_000_000_000n,
  overdraftNanoUsd: 0n,
  burnOrder: 'expiry' as const
}

/** A service over the in-memory store that keeps every payload its hooks are handed. */
function makeService(): {
  service: WalletService
  store: InMemoryWalletStore
  granted: object[]
  audits: [string, unknown][]
} {
  const store = new InMemoryWalletStore({ burnOrder: 'expiry' })
  const granted: object[] = []
  const audits: [string, unknown][] = []
  const hooks: WalletEventHooks = {
    granted: (_ref, data): void => void granted.push(data),
    depleted: (): void => undefined,
    insufficient: (): void => undefined,
    audit: (action, data): void => void audits.push([action, data])
  }
  return { service: new WalletService(store, OPTIONS, hooks), store, granted, audits }
}

/** The `details` of the refusal `act` rejects with. */
async function detailsOf(act: Promise<unknown>): Promise<unknown> {
  const error = await act.then(
    () => {
      throw new Error('accepted')
    },
    (thrown: unknown) => thrown as AiTokensException
  )
  return (error.getResponse() as { error: { details: unknown } }).error.details
}

describe('WalletService refusal details', () => {
  /** A host reads which rule refused its call. */
  it.each([
    [
      'a debit with no usageRecordId and no reason',
      (s: WalletService) => s.debit(REF, { amountNanoUsd: 1n, idempotencyKey: 'k' }),
      'a debit without a usageRecordId must carry a reason'
    ],
    [
      'a zero grant',
      (s: WalletService) => s.grant(REF, { amountNanoUsd: 0n, idempotencyKey: 'k', reason: 'r' }),
      'grant amount must be a bigint from 1 to 9223372036854775807'
    ],
    [
      'a zero debit',
      (s: WalletService) => s.debit(REF, { amountNanoUsd: 0n, idempotencyKey: 'k', reason: 'r' }),
      'debit amount must be a bigint from 1 to 9223372036854775807'
    ],
    [
      'a zero refund',
      (s: WalletService) => s.refund(REF, { amountNanoUsd: 0n, idempotencyKey: 'k', reason: 'r' }),
      'refund amount must be a bigint from 1 to 9223372036854775807'
    ],
    [
      'a zero adjustment',
      (s: WalletService) => s.adjust(REF, { amountNanoUsd: 0n, idempotencyKey: 'k', reason: 'r' }),
      'adjustment amount must be a non-zero bigint within -9223372036854775808 to 9223372036854775807'
    ],
    [
      'a zero settlement adjustment',
      (s: WalletService) =>
        s.settleAdjustment(REF, { amountNanoUsd: 0n, idempotencyKey: 'k', reason: 'r' }),
      'settlement adjustment amount must be a non-zero bigint within -9223372036854775808 to 9223372036854775807'
    ],
    [
      'a key-scoped owner',
      (s: WalletService) => s.getBalance({ ...REF, ownerType: 'key' as never }),
      "'key' scopes cannot own a wallet"
    ],
    [
      'a fractional priority',
      (s: WalletService) =>
        s.grant(REF, { amountNanoUsd: 1n, priority: 0.5, idempotencyKey: 'k', reason: 'r' }),
      'grant priority must be a whole number'
    ]
  ])('names the reason for %s', async (_name, act, reason) => {
    expect(await detailsOf(act(makeService().service))).toEqual({ reason })
  })

  /** An overdraw names what was there and what was asked for. */
  it('carries the balance and the requested amount of an insufficient debit', async () => {
    const { service } = makeService()
    await service.grant(REF, { amountNanoUsd: 5n, idempotencyKey: 'g', reason: 'r' })
    expect(
      await detailsOf(service.debit(REF, { amountNanoUsd: 9n, idempotencyKey: 'd', reason: 'r' }))
    ).toEqual({ balanceNanoUsd: '5', requestedNanoUsd: '9' })
  })

  /** A store conflict names the tenant and the key. */
  it('carries the tenant and the key of an idempotency conflict', async () => {
    const { service, store } = makeService()
    jest
      .spyOn(store, 'conditionalDebit')
      .mockRejectedValue(new LedgerIdempotencyConflict('t1', 'd'))
    expect(
      await detailsOf(service.debit(REF, { amountNanoUsd: 1n, idempotencyKey: 'd', reason: 'r' }))
    ).toEqual({ tenantId: 't1', idempotencyKey: 'd' })
  })

  /** A refund into a wallet the store does not have says so. */
  it('says the wallet does not exist', async () => {
    const { service, store } = makeService()
    jest.spyOn(store, 'appendEntry').mockRejectedValue(new WalletMissingError())
    expect(
      await detailsOf(service.refund(REF, { amountNanoUsd: 1n, idempotencyKey: 'f', reason: 'r' }))
    ).toEqual({ reason: 'wallet does not exist' })
  })

  /** A store may reject with nothing at all; that is still a typed store error. */
  it('maps a store that rejects with undefined to a store error', async () => {
    const { service, store } = makeService()
    jest.spyOn(store, 'appendEntry').mockRejectedValue(undefined)
    const error = await service
      .refund(REF, { amountNanoUsd: 1n, idempotencyKey: 'f', reason: 'r' })
      .catch((thrown: unknown) => thrown as AiTokensException)
    expect((error as AiTokensException).getResponse()).toMatchObject({
      error: { code: 'AI_TOKENS_STORE_ERROR' }
    })
  })
})

describe('WalletService owner types', () => {
  type Call = [string, (service: WalletService, ref: WalletRef) => Promise<unknown>]
  /** The operations that act on a wallet: they take a tenant, a team or a user only. */
  const refusing: Call[] = [
    ['grant', (s, ref) => s.grant(ref, { amountNanoUsd: 1n, idempotencyKey: 'k', reason: 'r' })],
    ['debit', (s, ref) => s.debit(ref, { amountNanoUsd: 1n, idempotencyKey: 'k', reason: 'r' })],
    ['adjust', (s, ref) => s.adjust(ref, { amountNanoUsd: 1n, idempotencyKey: 'k', reason: 'r' })],
    ['reconcile', (s, ref) => s.reconcile(ref)]
  ]
  /** What reads a stored wallet or gives it its money back, whatever type it was stored under. */
  const draining: Call[] = [
    ['getBalance', (s, ref) => s.getBalance(ref)],
    ['getBalanceBreakdown', (s, ref) => s.getBalanceBreakdown(ref)],
    ['getEntries', (s, ref) => s.getEntries(ref)],
    ['refund', (s, ref) => s.refund(ref, { amountNanoUsd: 1n, idempotencyKey: 'f', reason: 'r' })],
    [
      'settleAdjustment',
      (s, ref) => s.settleAdjustment(ref, { amountNanoUsd: 1n, idempotencyKey: 'a', reason: 'r' })
    ]
  ]
  const LEGACY = { ...REF, ownerType: 'project' as never }
  /** The grant such a wallet already holds, written straight to the store. */
  const SEED = {
    walletId: '',
    type: 'grant' as const,
    amountNanoUsd: 5n,
    priority: 0,
    idempotencyKey: 'g',
    reason: 'r',
    effectiveAt: new Date(0)
  }

  /** A service whose store records the name of every method it is asked to run. */
  function watched(): { service: WalletService; store: InMemoryWalletStore; reached: string[] } {
    const reached: string[] = []
    const store = new Proxy(new InMemoryWalletStore({ burnOrder: 'expiry' }), {
      get: (target, key): unknown => {
        const member: unknown = Reflect.get(target, key)
        if (typeof member !== 'function') return member
        return (...args: unknown[]): unknown => {
          reached.push(String(key))
          return Reflect.apply(member, target, args) as unknown
        }
      }
    })
    return { service: new WalletService(store, OPTIONS), store, reached }
  }

  /** Only a tenant, a team or a user owns a wallet: anything else is refused before the store is asked. */
  it.each(refusing)(
    'refuses an unknown owner type on %s before any store call',
    async (_name, call) => {
      for (const ownerType of ['project', 'User', '', 'toString', '__proto__']) {
        const { service, reached } = watched()
        expect(await detailsOf(call(service, { ...REF, ownerType: ownerType as never }))).toEqual({
          reason: 'wallet.ownerType must be one of tenant, team or user'
        })
        expect(reached).toEqual([])
      }
    }
  )

  /** A wallet stored under another type is not stranded: each read and each return of money reaches the store. */
  it.each(draining)(
    'lets %s reach a wallet stored under another owner type',
    async (_name, call) => {
      const { service, store, reached } = watched()
      await store.appendEntry(LEGACY, SEED)
      reached.length = 0
      await expect(call(service, LEGACY)).resolves.toBeDefined()
      expect(reached.length).toBeGreaterThan(0)
    }
  )

  /** A host sees what it has to drain from such a wallet. */
  it('reads the balance and the entries of a wallet stored under another owner type', async () => {
    const { service, store } = watched()
    await store.appendEntry(LEGACY, SEED)
    expect((await service.getBalance(LEGACY)).nanoUsd).toBe(5n)
    expect((await service.getEntries(LEGACY)).entries).toMatchObject([
      { type: 'grant', amountNanoUsd: 5n }
    ])
  })

  /** A `'key'` owner has no wallet to read or to give money back to. */
  it.each(draining)('refuses a key-scoped owner on %s', async (_name, call) => {
    const { service, reached } = watched()
    expect(await detailsOf(call(service, { ...REF, ownerType: 'key' as never }))).toEqual({
      reason: "'key' scopes cannot own a wallet"
    })
    expect(reached).toEqual([])
  })

  /** The three owner types are unaffected. */
  it.each(['tenant', 'team', 'user'] as const)(
    'grants to and reads a %s wallet',
    async (ownerType) => {
      const { service, reached } = watched()
      await service.grant(
        { ...REF, ownerType },
        { amountNanoUsd: 5n, idempotencyKey: 'g', reason: 'r' }
      )
      expect((await service.getBalance({ ...REF, ownerType })).nanoUsd).toBe(5n)
      expect(reached).toContain('appendEntry')
    }
  )
})

describe('WalletService audit and event payloads', () => {
  /** A grant with no expiry puts no `expiresAt` key on the event. */
  it('leaves expiresAt off the granted event of a grant that has none', async () => {
    const { service, granted } = makeService()
    await service.grant(REF, { amountNanoUsd: 5n, idempotencyKey: 'g', reason: 'r' })
    expect(granted).toHaveLength(1)
    expect('expiresAt' in defined(granted[0])).toBe(false)
  })

  /** The audit of a grant and of an adjustment name the tenant, wallet, entry, amount and reason. */
  it.each([
    [
      'ai_tokens.wallet.granted',
      (s: WalletService) => s.grant(REF, { amountNanoUsd: 5n, idempotencyKey: 'g', reason: 'why' }),
      { expiresAt: null }
    ],
    [
      'ai_tokens.wallet.adjusted',
      (s: WalletService) =>
        s.adjust(REF, { amountNanoUsd: 5n, idempotencyKey: 'a', reason: 'why' }),
      {}
    ]
  ])('records the details of %s', async (action, act, extra) => {
    const { service, audits } = makeService()
    const entry = await act(service)
    expect(audits).toEqual([
      [
        action,
        {
          tenantId: 't1',
          walletId: entry.walletId,
          owner: { type: 'user', id: 'u1' },
          entryId: entry.id,
          amountNanoUsd: '5',
          reason: 'why',
          ...extra
        }
      ]
    ])
  })

  /** A grant with an expiry names the instant, as an ISO string. */
  it('names the expiry of a grant on its audit event', async () => {
    const { service, audits } = makeService()
    const expiresAt = new Date('2031-01-02T03:04:05.000Z')
    await service.grant(REF, { amountNanoUsd: 5n, idempotencyKey: 'g', reason: 'r', expiresAt })
    expect(audits[0]?.[1]).toMatchObject({ expiresAt: '2031-01-02T03:04:05.000Z' })
  })

  /** A custom store may hand back an entry with no expiry, or an unusable one, once the grant has committed. */
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an invalid date', new Date(Number.NaN)]
  ])('audits a grant whose stored expiry is %s as not expiring', async (_name, expiresAt) => {
    const { service, store, audits } = makeService()
    const append = store.appendEntry.bind(store)
    jest
      .spyOn(store, 'appendEntry')
      .mockImplementation(async (...args) => ({ ...(await append(...args)), expiresAt }) as never)
    await expect(
      service.grant(REF, { amountNanoUsd: 5n, idempotencyKey: 'g', reason: 'r' })
    ).resolves.toBeDefined()
    expect(audits[0]?.[1]).toMatchObject({ expiresAt: null })
  })

  /** A replayed grant writes no second event, so the audit does not repeat the owner either. */
  it('writes no second audit event for a replayed grant', async () => {
    const { service, audits } = makeService()
    const input = { amountNanoUsd: 5n, idempotencyKey: 'g', reason: 'r' }
    await service.grant(REF, input)
    await service.grant(REF, input)
    expect(audits).toHaveLength(1)
  })

  /** The audit of a reconcile says what was reconciled. */
  it('records the details of a reconcile', async () => {
    const { service, audits } = makeService()
    const entry = await service.grant(REF, {
      amountNanoUsd: 5n,
      idempotencyKey: 'g',
      reason: 'why'
    })
    audits.length = 0
    await service.reconcile(REF)
    expect(audits).toEqual([
      [
        'ai_tokens.wallet.reconciled',
        { tenantId: 't1', walletId: entry.walletId, balanceNanoUsd: '5' }
      ]
    ])
  })
})

describe('WalletService, what the store is handed', () => {
  /** An optional field the caller leaves out is no key of the entry, and the wallet id is left for the store to assign. */
  it.each([
    [
      'grant',
      (s: WalletService) => s.grant(REF, { amountNanoUsd: 5n, idempotencyKey: 'k', reason: 'r' }),
      'appendEntry',
      ['amountNanoUsd', 'effectiveAt', 'idempotencyKey', 'priority', 'reason', 'type', 'walletId']
    ],
    [
      'refund',
      (s: WalletService) => s.refund(REF, { amountNanoUsd: 5n, idempotencyKey: 'k', reason: 'r' }),
      'appendEntry',
      ['amountNanoUsd', 'effectiveAt', 'idempotencyKey', 'priority', 'reason', 'type', 'walletId']
    ],
    [
      'settlement adjustment',
      (s: WalletService) =>
        s.settleAdjustment(REF, { amountNanoUsd: 5n, idempotencyKey: 'k', reason: 'r' }),
      'appendEntry',
      ['amountNanoUsd', 'effectiveAt', 'idempotencyKey', 'priority', 'reason', 'type', 'walletId']
    ],
    [
      'debit with a reason only',
      (s: WalletService) => s.debit(REF, { amountNanoUsd: 5n, idempotencyKey: 'k', reason: 'r' }),
      'conditionalDebit',
      ['amountNanoUsd', 'effectiveAt', 'idempotencyKey', 'priority', 'reason', 'type', 'walletId']
    ],
    [
      'debit with a record only',
      (s: WalletService) =>
        s.debit(REF, { amountNanoUsd: 5n, idempotencyKey: 'k', usageRecordId: 'u' }),
      'conditionalDebit',
      [
        'amountNanoUsd',
        'effectiveAt',
        'idempotencyKey',
        'priority',
        'type',
        'usageRecordId',
        'walletId'
      ]
    ]
  ] as const)('hands the store only the fields of a %s', async (_name, act, method, keys) => {
    const { service, store } = makeService()
    await store.appendEntry(REF, {
      walletId: '',
      type: 'grant',
      amountNanoUsd: 100n,
      priority: 0,
      effectiveAt: new Date(0),
      idempotencyKey: 'seed',
      reason: 'r'
    })
    const write = jest.spyOn(store, method)
    await act(service)
    const entry = write.mock.calls[0]?.[1]
    expect(Object.keys(entry ?? {}).sort()).toEqual(keys)
    expect(entry?.walletId).toBe('')
  })

  /** A record id the caller gives is passed on by a refund and by a settlement adjustment. */
  it.each([
    [
      'refund',
      (s: WalletService) =>
        s.refund(REF, { amountNanoUsd: 5n, usageRecordId: 'u', idempotencyKey: 'k', reason: 'r' })
    ],
    [
      'settlement adjustment',
      (s: WalletService) =>
        s.settleAdjustment(REF, {
          amountNanoUsd: 5n,
          usageRecordId: 'u',
          idempotencyKey: 'k',
          reason: 'r'
        })
    ]
  ])('passes the record id of a %s', async (_name, act) => {
    const { service } = makeService()
    await service.grant(REF, { amountNanoUsd: 5n, idempotencyKey: 'g', reason: 'r' })
    expect(await act(service)).toMatchObject({ usageRecordId: 'u' })
  })

  /** The expiry of a grant reaches both the entry and the event. */
  it('passes the expiry of a grant to the entry and the event', async () => {
    const { service, granted } = makeService()
    const expiresAt = new Date('2999-01-01T00:00:00.000Z')
    const entry = await service.grant(REF, {
      amountNanoUsd: 5n,
      expiresAt,
      idempotencyKey: 'g',
      reason: 'r'
    })
    expect(entry.expiresAt).toEqual(expiresAt)
    expect(granted).toEqual([
      { walletId: entry.walletId, entryId: entry.id, amountNanoUsd: 5n, expiresAt }
    ])
  })

  /** A function is not the store's missing-wallet signal, whatever it carries. */
  it('reads a thrown function that carries the missing-wallet mark as a store error', async () => {
    const { service, store } = makeService()
    jest
      .spyOn(store, 'appendEntry')
      .mockRejectedValue(Object.assign(() => undefined, { isWalletMissing: true }))
    const error = await service
      .refund(REF, { amountNanoUsd: 1n, idempotencyKey: 'f', reason: 'r' })
      .catch((thrown: unknown) => thrown as AiTokensException)
    expect((error as AiTokensException).getResponse()).toMatchObject({
      error: { code: 'AI_TOKENS_STORE_ERROR' }
    })
  })
})
