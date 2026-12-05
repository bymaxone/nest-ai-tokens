/**
 * @fileoverview The wallet service: balances and breakdowns at an instant, and the refusals that name their reason.
 * @layer server
 */

import type { AiTokensErrorResponse, WalletRef } from '../../shared'
import type { IWalletStore } from '../interfaces'
import type { AiTokensException } from '../errors'
import { WalletService } from './wallet.service'
import { defined } from '../../../test/fakes/defined'
import {
  OPTIONS,
  REF,
  expectRejectCode,
  makeService,
  throwingStore
} from '../../../test/fakes/wallet-service-fixtures'

describe('WalletService.getBalance and getBalanceBreakdown with an instant', () => {
  const start = new Date('2030-01-01T00:00:00.000Z')

  /** No options: the balance is the materialized one, with no asOf on the answer and no call to `balanceAt`. */
  it('answers a call without options from the materialized balance, with no asOf', async () => {
    const { service, store } = makeService({ now: () => start })
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'g', reason: 'g' })
    const spy = jest.spyOn(store, 'balanceAt')
    expect(await service.getBalance(REF)).toEqual({ nanoUsd: 100n, credits: 1e-7 })
    expect(spy).not.toHaveBeenCalled()
  })

  /** With options, asOf defaults to now; an instant up to 5 s behind is evaluated at now; the answer says which was used. */
  it.each([
    ['no asOf', undefined, start],
    ['an asOf 4 s behind', new Date(start.getTime() - 4000), start],
    ['an asOf ahead', new Date(start.getTime() + 60_000), new Date(start.getTime() + 60_000)]
  ] as const)('evaluates at the instant for %s', async (_name, asOf, used) => {
    const { service } = makeService({ now: () => start })
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'g', reason: 'g' })
    const balance = await service.getBalance(REF, asOf === undefined ? {} : { asOf })
    expect(balance.asOf).toEqual(used)
    expect(balance.nanoUsd).toBe(100n)
  })

  /** An instant further behind than the tolerance is refused: nothing answers for the past. */
  it('refuses an asOf more than 5 seconds behind now', async () => {
    const { service } = makeService({ now: () => start })
    await expectRejectCode(
      service.getBalance(REF, { asOf: new Date(start.getTime() - 5001) }),
      'AI_TOKENS_INVALID_CONFIG'
    )
    await expectRejectCode(
      service.getBalanceBreakdown(REF, { asOf: new Date(start.getTime() - 60_000) }),
      'AI_TOKENS_INVALID_CONFIG'
    )
    await expectRejectCode(
      service.getBalance(REF, { asOf: new Date('nope') }),
      'AI_TOKENS_INVALID_CONFIG'
    )
  })

  /** A grant not yet effective is out, a due one is in, and the breakdown agrees with the total. */
  it('counts what could be spent at the instant: pending out, due in', async () => {
    const { service } = makeService({ now: () => start })
    await service.grant(REF, { amountNanoUsd: 100n, idempotencyKey: 'live', reason: 'g' })
    await service.grant(REF, {
      amountNanoUsd: 40n,
      idempotencyKey: 'later',
      reason: 'g',
      effectiveAt: new Date(start.getTime() + 3_600_000)
    })
    expect((await service.getBalance(REF, {})).nanoUsd).toBe(100n)
    const ahead = new Date(start.getTime() + 7_200_000)
    const breakdown = await service.getBalanceBreakdown(REF, { asOf: ahead })
    expect(breakdown.nanoUsd).toBe(140n)
    expect(breakdown.buckets.map((bucket) => bucket.remainingNanoUsd).sort()).toEqual([100n, 40n])
    expect(breakdown.unallocatedNanoUsd).toBe(0n)
    expect(breakdown.asOf).toEqual(ahead)
  })

  /** A bucket carries its expiry and reason only when the store reported them. */
  it('maps a bucket with and without an expiry and a reason', async () => {
    const expiresAt = new Date(start.getTime() + 1000)
    const store = {
      getWallet: jest.fn(),
      balanceBreakdown: jest.fn().mockResolvedValue({
        asOf: start,
        nanoUsd: 3_000_000_000n,
        unallocatedNanoUsd: 0n,
        buckets: [
          {
            grantEntryId: 'a',
            remainingNanoUsd: 1_000_000_000n,
            priority: 0,
            expiresAt,
            reason: 'why'
          },
          { grantEntryId: 'b', remainingNanoUsd: 2_000_000_000n, priority: 1 }
        ]
      })
    } as unknown as IWalletStore
    const found = await new WalletService(
      store,
      OPTIONS,
      undefined,
      () => start
    ).getBalanceBreakdown(REF)
    expect(found.buckets).toEqual([
      {
        grantEntryId: 'a',
        remainingNanoUsd: 1_000_000_000n,
        remainingCredits: 1,
        priority: 0,
        expiresAt,
        reason: 'why'
      },
      { grantEntryId: 'b', remainingNanoUsd: 2_000_000_000n, remainingCredits: 2, priority: 1 }
    ])
  })

  /** A store without the methods is refused with a typed error, never answered from the materialized balance. */
  it('refuses a store without balanceAt or balanceBreakdown', async () => {
    const bare = { getWallet: jest.fn() } as unknown as IWalletStore
    const service = new WalletService(bare, OPTIONS, undefined, () => start)
    await expectRejectCode(service.getBalance(REF, {}), 'AI_TOKENS_INVALID_CONFIG')
    await expectRejectCode(service.getBalanceBreakdown(REF), 'AI_TOKENS_INVALID_CONFIG')
    expect(Reflect.get(bare, 'getWallet')).not.toHaveBeenCalled()
  })

  /** A failure of the store on the instant reads, and on the source refund, crosses as a typed error. */
  it.each([
    ['balanceAt', (service: WalletService) => service.getBalance(REF, {})],
    ['balanceBreakdown', (service: WalletService) => service.getBalanceBreakdown(REF)],
    [
      'refundToSource',
      (service: WalletService) =>
        service.refund(REF, {
          amountNanoUsd: 1n,
          idempotencyKey: 'r1',
          reason: 'r',
          restore: 'source'
        })
    ]
  ] as const)('maps a failure of %s to a typed store error', async (method, call) => {
    const service = new WalletService(
      throwingStore(method, new Error('driver down')),
      OPTIONS,
      undefined,
      () => start
    )
    await expectRejectCode(call(service), 'AI_TOKENS_STORE_ERROR')
  })
})

/** The `details.reason` a refusal carries to the client, or undefined when the call is not refused. */
async function refusalReason(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return ((error as AiTokensException).getResponse() as AiTokensErrorResponse).error.details
      ?.reason
  }
  return undefined
}

describe('WalletService refusals name their reason', () => {
  const start = new Date('2030-01-01T00:00:00.000Z')
  const bare = (store: object): WalletService =>
    new WalletService(store as IWalletStore, OPTIONS, undefined, () => start)
  const refund = { amountNanoUsd: 1n, idempotencyKey: 'r1', reason: 'r' }

  /** The reason says what is missing, so the host knows which port to supply. */
  it.each([
    [
      'balanceAt',
      (service: WalletService) => service.getBalance(REF, {}),
      'the store does not implement balanceAt, which getBalance with options needs'
    ],
    [
      'balanceBreakdown',
      (service: WalletService) => service.getBalanceBreakdown(REF),
      'the store does not implement balanceBreakdown'
    ],
    [
      'refundToSource',
      (service: WalletService) => service.refund(REF, { ...refund, restore: 'source' }),
      "the store does not implement refundToSource, which restore: 'source' needs"
    ]
  ] as const)('names the missing store method %s', async (_method, call, reason) => {
    expect(await refusalReason(call(bare({ getWallet: jest.fn() })))).toBe(reason)
  })

  /** Each invalid argument of the read and the refund names what was wrong. */
  it.each([
    [
      'an asOf too far behind',
      (service: WalletService) =>
        service.getBalance(REF, { asOf: new Date(start.getTime() - 5001) }),
      'asOf is in the past: a balance is answered for now or later, not for an instant that is gone'
    ],
    [
      'options that are not an object',
      (service: WalletService) => service.getBalance(REF, 'now' as never),
      'options must be an object'
    ],
    [
      'an asOf getter that throws',
      (service: WalletService) =>
        service.getBalance(REF, {
          get asOf(): never {
            throw new Error('host-private-text')
          }
        }),
      'options asOf could not be read'
    ],
    [
      'an unknown restore mode',
      (service: WalletService) => service.refund(REF, { ...refund, restore: 'sourse' as never }),
      "refund restore must be 'source' or 'unallocated'"
    ],
    [
      'a debitEntryId that is not text',
      (service: WalletService) =>
        service.refund(REF, { ...refund, restore: 'source', debitEntryId: 7 as never }),
      'debitEntryId must be a string'
    ],
    [
      'a debitEntryId without restore source',
      (service: WalletService) => service.refund(REF, { ...refund, debitEntryId: 'd1' }),
      "a debitEntryId names the debit a refund restores: it needs restore: 'source'"
    ],
    [
      'a list order that is not asc or desc',
      (service: WalletService) => service.getEntries(REF, { order: 'sideways' as never }),
      "order must be 'asc' or 'desc'"
    ]
  ] as const)('names the reason for %s', async (_name, call, reason) => {
    const { service } = makeService({ now: () => start })
    expect(await refusalReason(call(service))).toBe(reason)
  })

  /** The instant exactly at the tolerance is still answered, and is answered at now. */
  it('answers an asOf exactly 5 seconds behind now, at now', async () => {
    const { service } = makeService({ now: () => start })
    const balance = await service.getBalance(REF, { asOf: new Date(start.getTime() - 5000) })
    expect(balance.asOf).toEqual(start)
  })

  /** An asOf at the same instant as now is answered at that instant, and is not the object the caller passed. */
  it('answers an asOf equal to now at that instant', async () => {
    const { service } = makeService({ now: () => start })
    const asOf = new Date(start.getTime())
    const balance = await service.getBalance(REF, { asOf })
    expect(balance.asOf?.getTime()).toBe(start.getTime())
  })

  /** A bucket has no expiresAt or reason key when the store reported none, not a key holding undefined. */
  it('leaves the expiry and reason keys off a bucket the store reported without them', async () => {
    const store = {
      getWallet: jest.fn(),
      balanceBreakdown: jest.fn().mockResolvedValue({
        asOf: start,
        nanoUsd: 1n,
        unallocatedNanoUsd: 0n,
        buckets: [{ grantEntryId: 'b', remainingNanoUsd: 1n, priority: 1 }]
      })
    }
    const found = await bare(store).getBalanceBreakdown(REF)
    expect(Object.keys(found.buckets[0] ?? {}).sort()).toEqual([
      'grantEntryId',
      'priority',
      'remainingCredits',
      'remainingNanoUsd'
    ])
  })

  /** A source refund hands the store exactly its entry and the instant, with no key for what the caller did not give. */
  it('hands the store a source refund with no key for a missing usageRecordId or debitEntryId', async () => {
    const refundToSource = jest
      .fn<Promise<unknown>, [WalletRef, { entry: object; debitEntryId?: string }]>()
      .mockResolvedValue({ id: 'e1' })
    await bare({ getWallet: jest.fn(), refundToSource }).refund(REF, {
      ...refund,
      restore: 'source'
    })
    expect(refundToSource).toHaveBeenCalledWith(REF, {
      entry: {
        walletId: '',
        type: 'refund',
        amountNanoUsd: 1n,
        priority: 0,
        effectiveAt: start,
        idempotencyKey: 'r1',
        reason: 'r'
      },
      now: start
    })
    const { entry, ...rest } = defined(refundToSource.mock.calls[0])[1]
    expect(Object.keys(entry)).not.toContain('usageRecordId')
    expect(Object.keys(rest)).not.toContain('debitEntryId')
  })

  /** When the caller names the usage record and the debit, both reach the store. */
  it('hands the store the usageRecordId and the debitEntryId the caller named', async () => {
    const refundToSource = jest
      .fn<
        Promise<unknown>,
        [WalletRef, { entry: { usageRecordId?: string }; debitEntryId?: string }]
      >()
      .mockResolvedValue({ id: 'e1' })
    await bare({ getWallet: jest.fn(), refundToSource }).refund(REF, {
      ...refund,
      restore: 'source',
      usageRecordId: 'ur1',
      debitEntryId: 'd1'
    })
    expect(defined(refundToSource.mock.calls[0])[1].entry.usageRecordId).toBe('ur1')
    expect(defined(refundToSource.mock.calls[0])[1].debitEntryId).toBe('d1')
  })
})
