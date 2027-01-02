/**
 * @fileoverview The wallet actions of the admin plane: what a grant and an adjustment accept, what they refuse before any store is
 * touched, and that the service's own audit event is the only one recorded.
 * @layer test
 */

import { runInNewContext } from 'node:vm'
import { Test } from '@nestjs/testing'
import { BymaxAiTokensModule, WalletService } from '@bymax-one/nest-ai-tokens'
import type { AiTokensEvent, AiTokensException, IAiTokensStore } from '@bymax-one/nest-ai-tokens'
import { makeFullStore } from '../../../test/fakes/full-store'
import { BymaxAiTokensAdminModule } from '../admin.module'
import { AiTokensAdminActionsService } from './admin-actions.service'

type Compiled = Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>>

const booted: Compiled[] = []

afterEach(async () => {
  await Promise.all(booted.splice(0).map((moduleRef) => moduleRef.close()))
})

/**
 * Run the actions against a clock the test moves. A fake-timer library cannot do it: the realm guard of the module refuses a replaced `Date`.
 *
 * @returns The setter of the instant the actions read as now.
 */
function clockOf(actions: AiTokensAdminActionsService, start: Date): (at: Date) => void {
  let at = start
  const context = Reflect.get(actions, 'wallet') as object
  Reflect.set(actions, 'wallet', { ...context, now: (): Date => at })
  return (next) => {
    at = next
  }
}

/** The code a typed refusal carries, and the details it names. */
function refusal(error: unknown): { code: string; argument: unknown; feature?: unknown } {
  const body = (error as AiTokensException).getResponse() as {
    error: { code: string; details?: { argument?: unknown; feature?: unknown } }
  }
  return {
    code: body.error.code,
    argument: body.error.details?.argument,
    ...(body.error.details?.feature === undefined ? {} : { feature: body.error.details.feature })
  }
}

/** A store whose every port method counts its calls. */
function counted(): { store: IAiTokensStore; calls: () => number } {
  const inner = makeFullStore()
  let total = 0
  const store = new Proxy(inner, {
    get(target, name, receiver): unknown {
      const member: unknown = Reflect.get(target, name, receiver)
      if (typeof member !== 'function') return member
      return (...args: unknown[]): unknown => {
        total += 1
        return Reflect.apply(member, target, args)
      }
    }
  })
  return { store, calls: () => total }
}

interface Harness {
  readonly actions: AiTokensAdminActionsService
  readonly store: IAiTokensStore
  readonly calls: () => number
  readonly audits: AiTokensEvent[]
  /** The types of the events the sink rejected. */
  readonly rejected: string[]
  readonly wallets: () => WalletService
}

/** Both modules over a counting store, with an event sink that keeps every audit event, or throws on it. */
async function boot(
  options: { wallets?: boolean; throwing?: boolean; rate?: bigint } = {}
): Promise<Harness> {
  const { store, calls } = counted()
  const audits: AiTokensEvent[] = []
  const rejected: string[] = []
  const sink = {
    deliver: (event: AiTokensEvent): Promise<void> => {
      if (event.type !== 'ai_tokens.audit') return Promise.resolve()
      audits.push(event)
      if (options.throwing !== true) return Promise.resolve()
      rejected.push(event.type)
      return Promise.reject(new Error('sink down'))
    }
  }
  const moduleRef = await Test.createTestingModule({
    imports: [
      BymaxAiTokensModule.forRoot({
        store,
        scopeResolver: (): never => {
          throw new Error('unused')
        },
        ...(options.wallets === false
          ? {}
          : { wallets: { creditRateNanoUsd: options.rate ?? 1_000_000n } }),
        events: { sink }
      }),
      BymaxAiTokensAdminModule.forRoot()
    ]
  }).compile()
  booted.push(moduleRef)
  await moduleRef.init()
  const booted0 = calls()
  return {
    actions: moduleRef.get(AiTokensAdminActionsService),
    store,
    calls: () => calls() - booted0,
    audits,
    rejected,
    wallets: () => moduleRef.get(WalletService)
  }
}

/** The first and the last instant the wallet service accepts: the start of the year 1 and the end of the year 9999. */
const FIRST_SUPPORTED_MS = -62_135_596_800_000
const LAST_SUPPORTED_MS = 253_402_300_799_999

const OWNER = { type: 'tenant', id: 't1' }

/** The prefixes the metering path writes in the wallet, written out so that a renamed constant cannot hide a change. */
const METERING_KEYS = [
  'hold:',
  'hold-rollback:',
  'record:',
  'record-rollback:',
  'capture:',
  'release:',
  'reverse:'
]

/** A grant's parameters, with `over` replacing members and `undefined` removing one. */
function grant(over: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    tenantId: 't1',
    owner: OWNER,
    amount: { nanoUsd: '5000000' },
    reason: 'goodwill',
    idempotencyKey: 'g-1',
    actor: 'op-1',
    ...over
  }
  return Object.fromEntries(Object.entries(base).filter(([, value]) => value !== undefined))
}

/** An adjustment's parameters. */
function adjust(over: Record<string, unknown> = {}): Record<string, unknown> {
  return grant({ idempotencyKey: 'a-1', amount: { nanoUsd: '1000000' }, ...over })
}

/** A refusal row: the member, what is wrong with it, its value, the argument name when that is nested, and the other input the case needs. */
type Row = readonly [string, string, unknown, (string | undefined)?, Record<string, unknown>?]

/** Every refusal row with the argument name it must carry, which is its member unless it names a nested one. */
function named(rows: readonly Row[]): [string, string, unknown, string, Record<string, unknown>][] {
  return rows.map(([member, what, value, nested, extra]) => [
    member,
    what,
    value,
    nested ?? member,
    extra ?? {}
  ])
}

const INT64_MAX = '9223372036854775807'
const INT64_OVER = '9223372036854775808'
const INT64_MIN = '-9223372036854775808'
const INT64_UNDER = '-9223372036854775809'

/** Values both actions refuse on the common members, by the member that carries them. */
const COMMON_REFUSALS: readonly Row[] = [
  ['actor', 'a control character', 'op\u0007'],
  ['actor', 'a NUL', 'op\u0000'],
  ['actor', 'a bidi override', 'op‮'],
  ['actor', 'a line separator', 'op '],
  ['actor', 'an unpaired surrogate', 'op\uD800'],
  ['actor', 'an empty text', ''],
  ['actor', 'a long text', 'x'.repeat(257)],
  ['actor', 'a number', 7],
  ['actor', 'a missing value', undefined],
  ['idempotencyKey', 'a NUL', 'k\u0000'],
  ['idempotencyKey', 'an empty text', ''],
  ['idempotencyKey', 'a missing value', undefined],
  ['idempotencyKey', 'the activation prefix', 'activate:g-1'],
  ['idempotencyKey', 'the expiry prefix', 'expiry:g-1'],
  ['idempotencyKey', 'the hold prefix', 'hold:g-1'],
  ['idempotencyKey', 'the hold rollback prefix', 'hold-rollback:g-1'],
  ['idempotencyKey', 'the record prefix', 'record:g-1'],
  ['idempotencyKey', 'the record rollback prefix', 'record-rollback:g-1'],
  ['idempotencyKey', 'the capture prefix', 'capture:g-1'],
  ['idempotencyKey', 'the release prefix', 'release:g-1'],
  ['idempotencyKey', 'the reverse prefix', 'reverse:g-1'],
  ['reason', 'a NUL', 'why\u0000'],
  ['reason', 'an unpaired surrogate', 'why\uDC00'],
  ['reason', 'only white space', '   '],
  ['reason', 'a text over 500 characters', 'x'.repeat(501)],
  ['reason', 'a missing value', undefined],
  ['tenantId', 'an empty text', ''],
  ['tenantId', 'a missing value', undefined],
  ['owner', 'a missing value', undefined, 'owner.type'],
  ['owner', 'an owner of type key', { type: 'key', id: 'k1' }, 'owner.type'],
  ['owner', 'an unknown owner type', { type: 'robot', id: 'r1' }, 'owner.type'],
  ['owner', 'an empty owner id', { type: 'tenant', id: '' }, 'owner.id'],
  ['amount', 'a missing value', undefined],
  ['amount', 'a bare string', '5'],
  ['amount', 'a number member', { nanoUsd: 5 }],
  ['amount', 'a bigint member', { nanoUsd: 5n }],
  ['amount', 'both members', { nanoUsd: '5', credits: '5' }],
  ['amount', 'neither member', {}],
  ['amount', 'another member', { usd: '5' }],
  ['amount', 'an exponent', { nanoUsd: '5e6' }],
  ['amount', 'a plus sign', { nanoUsd: '+5' }],
  ['amount', 'white space', { nanoUsd: ' 5' }],
  ['amount', 'a fraction in nano-USD', { nanoUsd: '5.5' }],
  ['amount', 'a 31-digit text', { nanoUsd: '1'.repeat(31) }],
  ['amount', 'credits that are not whole nano-USD', { credits: '0.0000001' }],
  ['amount', 'credits with ten decimals', { credits: '0.0000000001' }],
  ['amount', 'credits with an exponent', { credits: '1e3' }],
  ['amount', 'an array', [{ nanoUsd: '5' }]]
]

/** What only a grant refuses. */
const GRANT_REFUSALS: readonly Row[] = [
  ['amount', 'zero', { nanoUsd: '0' }],
  ['amount', 'minus zero', { nanoUsd: '-0' }],
  ['amount', 'minus zero credits', { credits: '-0.000' }],
  ['amount', 'a negative amount', { nanoUsd: '-1' }],
  ['amount', 'one over int64', { nanoUsd: INT64_OVER }],
  ['priority', 'a fraction', 1.5],
  ['priority', 'a string', '1'],
  ['priority', 'NaN', Number.NaN],
  ['priority', 'a value over 32 bits', 2_147_483_648],
  ['priority', 'a value under 32 bits', -2_147_483_649],
  ['effectiveAt', 'an invalid date', new Date(Number.NaN)],
  ['effectiveAt', 'a string', '2030-01-01'],
  ['expiresAt', 'a date in the past', new Date(0)],
  ['expiresAt', 'an invalid date', new Date(Number.NaN)],
  ['effectiveAt', 'a date before the year 1', new Date(FIRST_SUPPORTED_MS - 1)],
  ['effectiveAt', 'a date after the year 9999', new Date(LAST_SUPPORTED_MS + 1)],
  ['expiresAt', 'a date after the year 9999', new Date(LAST_SUPPORTED_MS + 1)],
  [
    'expiresAt',
    'a date not after effectiveAt',
    new Date('2031-01-01'),
    undefined,
    { effectiveAt: new Date('2032-01-01') }
  ],
  [
    'expiresAt',
    'a date equal to effectiveAt',
    new Date('2031-01-01'),
    undefined,
    { effectiveAt: new Date('2031-01-01') }
  ]
]

/** What only an adjustment refuses. */
const ADJUST_REFUSALS: readonly Row[] = [
  ['amount', 'zero', { nanoUsd: '0' }],
  ['amount', 'minus zero', { nanoUsd: '-0' }],
  ['amount', 'minus zero credits', { credits: '-0.000' }],
  ['amount', 'one over int64', { nanoUsd: INT64_OVER }],
  ['amount', 'one under int64', { nanoUsd: INT64_UNDER }],
  ['priority', 'a member an adjustment does not take', 1],
  ['expiresAt', 'a member an adjustment does not take', new Date('2031-01-01')]
]

describe('grantCredits', () => {
  /** A grant in nano-USD lands as a grant entry whose figures are text. */
  it('writes the grant and returns its view', async () => {
    const { actions, audits } = await boot()
    const view = await actions.grantCredits(grant({ priority: 3 }))
    expect(view).toMatchObject({ kind: 'grant', amountNanoUsd: '5000000' })
    expect(audits).toHaveLength(1)
    expect(audits[0]?.data).toMatchObject({ actor: 'op-1' })
  })

  /** The priority and the expiry the caller gave are what the wallet holds, and the dates come back as given. */
  it('keeps the priority, the effective date and the expiry', async () => {
    const { actions, store } = await boot()
    const expiresAt = new Date(Date.now() + 365 * 86_400_000)
    const view = await actions.grantCredits(grant({ priority: 3, expiresAt }))
    expect(view.expiresAt).toBe(expiresAt.toISOString())
    const ref = { tenantId: 't1', ownerType: 'tenant', ownerId: 't1' } as const
    const open = await store.openGrants?.(ref, 'priority', new Date())
    expect(open).toMatchObject([{ priority: 3, expiresAt }])
    const later = new Date(Date.now() + 2 * 365 * 86_400_000)
    const dated = await actions.grantCredits(
      grant({
        idempotencyKey: 'g-2',
        effectiveAt: later,
        expiresAt: new Date(later.getTime() + 1000)
      })
    )
    expect(dated.effectiveAt).toBe(later.toISOString())
  })

  /** The first and the last supported instant are accepted, as the wallet service accepts them. */
  it('accepts an effective date and an expiry at the ends of the supported range', async () => {
    const { actions } = await boot()
    await expect(
      actions.grantCredits(
        grant({
          effectiveAt: new Date(FIRST_SUPPORTED_MS),
          expiresAt: new Date(LAST_SUPPORTED_MS)
        })
      )
    ).resolves.toMatchObject({ kind: 'grant' })
  })

  /** Something that only looks like a date is a refusal, never a raw error from reading it. */
  it.each([
    ['a proxy of a date', () => new Proxy(new Date('2031-01-01'), {})],
    ['an object that only inherits from Date', () => Object.create(Date.prototype) as unknown]
  ])('refuses %s as an expiry, naming the member', async (_what, make) => {
    const { actions, calls, audits } = await boot()
    const error = await actions
      .grantCredits(grant({ expiresAt: make() }))
      .catch((e: unknown): unknown => e)
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'expiresAt' })
    expect(calls()).toBe(0)
    expect(audits).toHaveLength(0)
  })

  /** A date from another realm, and a subclass whose own getTime throws, are dates: the intrinsic reads them. */
  it.each([
    [
      'a date from another realm',
      () => runInNewContext('new Date(Date.now() + 86400000 * 365)') as unknown
    ],
    [
      'a date whose subclass throws from getTime',
      () =>
        new (class extends Date {
          override getTime(): number {
            throw new Error('getTime')
          }
        })(Date.now() + 365 * 86_400_000)
    ]
  ])('accepts %s as an expiry', async (_what, make) => {
    const { actions } = await boot()
    await expect(actions.grantCredits(grant({ expiresAt: make() }))).resolves.toMatchObject({
      kind: 'grant'
    })
  })

  /** A priority is any 32-bit whole number, both ends included. */
  it.each([2_147_483_647, -2_147_483_648])('accepts the priority %d', async (priority) => {
    const { actions } = await boot()
    await expect(actions.grantCredits(grant({ priority }))).resolves.toMatchObject({
      kind: 'grant'
    })
  })

  /** A reason of 500 characters is held; 501 is refused above. */
  it('accepts a reason of exactly 500 characters', async () => {
    const { actions } = await boot()
    const view = await actions.grantCredits(grant({ reason: 'x'.repeat(500) }))
    expect(view.description).toBe('x'.repeat(500))
  })

  /** Credits of more than one digit, with and without a fraction, are read whole. */
  it.each([
    ['12', '12000000'],
    ['12.5', '12500000'],
    ['1.123456', '1123456']
  ])('reads %s credits as %s nano-USD', async (credits, nano) => {
    const { actions } = await boot()
    const view = await actions.grantCredits(grant({ amount: { credits } }))
    expect(view.amountNanoUsd).toBe(nano)
  })

  /** Credits are converted at the module's rate. */
  it('reads an amount written in credits', async () => {
    const { actions } = await boot()
    const view = await actions.grantCredits(grant({ amount: { credits: '2.5' } }))
    expect(view).toMatchObject({ amountNanoUsd: '2500000' })
  })

  /** At one credit per USD a credit is 1e9 nano-USD: a written fraction lands exactly, and one that falls between two nano-USD is refused. */
  it('reads credits at a rate of 1e9 exactly and refuses a fraction below one nano-USD', async () => {
    const { actions } = await boot({ rate: 1_000_000_000n })
    const view = await actions.grantCredits(grant({ amount: { credits: '12.5' } }))
    expect(view.amountNanoUsd).toBe('12500000000')
    const error = await actions
      .grantCredits(grant({ amount: { credits: '0.0000000001' }, idempotencyKey: 'g-2' }))
      .catch((e: unknown): unknown => e)
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'amount' })
  })

  /** The reason reaches the service trimmed. */
  it('keeps a trimmed reason', async () => {
    const { actions, audits } = await boot()
    await actions.grantCredits(grant({ reason: '  goodwill  ' }))
    expect(JSON.stringify(audits[0]?.data)).toContain('goodwill')
    expect(JSON.stringify(audits[0]?.data)).not.toContain('  goodwill')
  })

  /** Both ends of int64 on each member. */
  it('accepts the largest amount and refuses one more, on both members', async () => {
    const { actions } = await boot()
    expect(
      await actions.grantCredits(grant({ amount: { nanoUsd: INT64_MAX }, idempotencyKey: 'max' }))
    ).toMatchObject({ amountNanoUsd: INT64_MAX })
    const error = await actions
      .grantCredits(grant({ amount: { credits: '9223372036854.775808' } }))
      .catch((e: unknown): unknown => e)
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'amount' })
  })

  /** A retried request answers with the stored entry and records no second audit event. */
  it('replays a repeated key without a second event', async () => {
    const { actions, audits } = await boot()
    const first = await actions.grantCredits(grant())
    const second = await actions.grantCredits(grant())
    expect(second).toEqual(first)
    expect(audits).toHaveLength(1)
  })

  /** A key that holds a reserved word after its first character is a caller's key, for both actions. */
  it('accepts a key that holds a reserved prefix later in the text', async () => {
    const { actions } = await boot()
    expect(await actions.grantCredits(grant({ idempotencyKey: 'grant:activate:x' }))).toMatchObject(
      { kind: 'grant' }
    )
    expect(await actions.adjustBalance(adjust({ idempotencyKey: 'adj:expiry:x' }))).toMatchObject({
      kind: 'adjustment'
    })
    for (const key of ['x-hold:1', 'a:record:1', 'my-capture:1', 'x:release:1', 'x:reverse:1']) {
      expect(await actions.grantCredits(grant({ idempotencyKey: key }))).toMatchObject({
        kind: 'grant'
      })
    }
  })

  /** The wallet service keeps taking the keys the admin layer refuses; only the admin entry is narrowed. */
  it('leaves the wallet service accepting a key of the metering namespace', async () => {
    const harness = await boot()
    const wallets = harness.wallets()
    const ref = { tenantId: 't1', ownerType: 'tenant' as const, ownerId: 't1' }
    for (const key of METERING_KEYS) {
      const entry = await wallets.grant(ref, {
        amountNanoUsd: 1_000_000n,
        idempotencyKey: `${key}svc`,
        reason: 'service'
      })
      expect(entry.idempotencyKey).toBe(`${key}svc`)
    }
    const adjusted = await wallets.adjust(ref, {
      amountNanoUsd: 1_000_000n,
      idempotencyKey: 'hold:adj',
      reason: 'service'
    })
    expect(adjusted.idempotencyKey).toBe('hold:adj')
  })

  /** What counts as the same payload: the amount, priority, expiry and reason. The actor and the effective date do not. */
  it('answers a retry that changes only the actor or the effective date with the stored entry', async () => {
    const { actions, audits } = await boot()
    const first = await actions.grantCredits(grant())
    const actorOnly = await actions.grantCredits(grant({ actor: 'op-2' }))
    const dateOnly = await actions.grantCredits(
      grant({ effectiveAt: new Date(Date.now() + 86_400_000) })
    )
    expect(actorOnly).toEqual(first)
    expect(dateOnly).toEqual(first)
    expect(audits).toHaveLength(1)
  })

  /** The key is scoped to one wallet: the same key for another owner is a second grant. */
  it('writes a second grant when the same key is used for another owner', async () => {
    const { actions } = await boot()
    const first = await actions.grantCredits(grant())
    const other = await actions.grantCredits(grant({ owner: { type: 'user', id: 'u-2' } }))
    expect(other.id).not.toBe(first.id)
  })

  /** The same key with another payload is the service's own refusal. */
  it('keeps the service refusal for a key reused with another amount', async () => {
    const { actions } = await boot()
    await actions.grantCredits(grant())
    const error = await actions
      .grantCredits(grant({ amount: { nanoUsd: '6000000' } }))
      .catch((e: unknown): unknown => e)
    expect(refusal(error).code).toBe('AI_TOKENS_IDEMPOTENCY_CONFLICT')
  })

  /** Each member the replay compares is a conflict when it differs, with the code the service gives. */
  it.each([
    ['priority', { priority: 1 }, { priority: 2 }],
    [
      'expiresAt',
      { expiresAt: new Date(Date.now() + 3_600_000) },
      { expiresAt: new Date(Date.now() + 7_200_000) }
    ],
    ['reason', { reason: 'goodwill' }, { reason: 'another reason' }]
  ])('refuses a key reused with another %s', async (_member, first, second) => {
    const { actions, audits } = await boot()
    await actions.grantCredits(grant(first))
    const error = await actions.grantCredits(grant(second)).catch((e: unknown): unknown => e)
    expect(refusal(error).code).toBe('AI_TOKENS_IDEMPOTENCY_CONFLICT')
    expect(audits).toHaveLength(1)
  })

  /** A grant and an adjustment under one key are not the same entry: the wallet compares the type. */
  it('refuses an adjustment under the key of a grant', async () => {
    const { actions, audits } = await boot()
    await actions.grantCredits(grant({ idempotencyKey: 'shared' }))
    const error = await actions
      .adjustBalance(adjust({ idempotencyKey: 'shared' }))
      .catch((e: unknown): unknown => e)
    expect(refusal(error).code).toBe('AI_TOKENS_IDEMPOTENCY_CONFLICT')
    expect(audits).toHaveLength(1)
  })

  /** An audit sink that fails does not fail the action. */
  it('survives a throwing audit sink', async () => {
    const { actions, audits, rejected } = await boot({ throwing: true })
    await expect(actions.grantCredits(grant())).resolves.toMatchObject({ kind: 'grant' })
    expect(audits).toHaveLength(1)
    expect(rejected).toEqual(['ai_tokens.audit'])
  })

  /** Without wallets nothing is called. */
  it('refuses as a disabled feature when wallets are off', async () => {
    const { actions, calls } = await boot({ wallets: false })
    const error = await actions.grantCredits(grant()).catch((e: unknown): unknown => e)
    expect(refusal(error)).toEqual({
      code: 'AI_TOKENS_FEATURE_DISABLED',
      argument: undefined,
      feature: 'wallets'
    })
    expect(calls()).toBe(0)
  })

  /** A name the action does not take is refused, not ignored. */
  it('refuses an unknown member by name', async () => {
    const { actions, calls } = await boot()
    const error = await actions
      .grantCredits(grant({ amountNanoUsd: 5n }))
      .catch((e: unknown): unknown => e)
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'amountNanoUsd' })
    expect(calls()).toBe(0)
  })

  /** A grant with a start and an end in the future lands with both. */
  it('writes a grant with an effective date and an expiry', async () => {
    const { actions } = await boot()
    const view = await actions.grantCredits(
      grant({
        effectiveAt: new Date(Date.now() + 365 * 86_400_000),
        expiresAt: new Date(Date.now() + 2 * 365 * 86_400_000)
      })
    )
    expect(view).toMatchObject({ kind: 'grant' })
  })

  /** An `expiresAt` equal to the instant the call runs at is not after it. */
  it('refuses an expiry equal to now and accepts one a millisecond after', async () => {
    const now = new Date('2030-06-01T00:00:00.000Z')
    const { actions, calls, audits } = await boot()
    clockOf(actions, now)
    const error = await actions
      .grantCredits(grant({ expiresAt: now }))
      .catch((e: unknown): unknown => e)
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'expiresAt' })
    expect(calls()).toBe(0)
    expect(audits).toHaveLength(0)
    const view = await actions.grantCredits(grant({ expiresAt: new Date(now.getTime() + 1) }))
    expect(view).toMatchObject({ kind: 'grant' })
  })

  /** A retry sent after the grant's expiry is refused, writes nothing and leaves the first grant standing. */
  it('refuses the retry of a grant that has since expired', async () => {
    const start = new Date('2030-06-01T00:00:00.000Z')
    const { actions, store, calls, audits } = await boot()
    const moveTo = clockOf(actions, start)
    const params = grant({ expiresAt: new Date(start.getTime() + 3_600_000) })
    const first = await actions.grantCredits(params)
    expect(audits).toHaveLength(1)
    const afterFirst = calls()
    moveTo(new Date(start.getTime() + 7_200_000))
    const error = await actions.grantCredits(params).catch((e: unknown): unknown => e)
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'expiresAt' })
    expect(calls()).toBe(afterFirst)
    expect(audits).toHaveLength(1)
    const ref = { tenantId: 't1', ownerType: 'tenant', ownerId: 't1' } as const
    const page = await store.listEntries?.(ref, { limit: 10 })
    expect(page?.entries).toHaveLength(1)
    expect(page?.entries[0]).toMatchObject({ id: first.id })
  })

  /** Parameters that are not an object. */
  it.each([[undefined], [null], ['x'], [[]]])('refuses %p as parameters', async (value) => {
    const { actions, calls } = await boot()
    const error = await actions.grantCredits(value).catch((e: unknown): unknown => e)
    expect(refusal(error).code).toBe('AI_TOKENS_INVALID_QUERY')
    expect(calls()).toBe(0)
  })

  /** Each refusal names the member, calls no store and records no event. */
  it.each(named([...COMMON_REFUSALS, ...GRANT_REFUSALS]))(
    'refuses %s given %s as invalid input before any call',
    async (member, _what, value, named, extra) => {
      const { actions, calls, audits } = await boot()
      const error = await actions
        .grantCredits(grant({ ...extra, [member]: value }))
        .catch((e: unknown): unknown => e)
      expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: named })
      expect(calls()).toBe(0)
      expect(audits).toHaveLength(0)
    }
  )
})

describe('adjustBalance', () => {
  /** A negative amount debits without a floor. */
  it('writes a negative adjustment', async () => {
    const { actions, audits } = await boot()
    await actions.grantCredits(grant())
    const view = await actions.adjustBalance(adjust({ amount: { nanoUsd: '-1000000' } }))
    expect(view).toMatchObject({ kind: 'adjustment', amountNanoUsd: '-1000000' })
    expect(audits).toHaveLength(2)
  })

  /** A manual debit larger than the balance is written, and the stored balance is the negative figure. */
  it('writes a debit larger than the balance and leaves the balance negative', async () => {
    const { actions, store, audits } = await boot()
    await actions.grantCredits(grant())
    await actions.adjustBalance(adjust({ amount: { nanoUsd: '-9000000' } }))
    expect(audits).toHaveLength(2)
    const ref = { tenantId: 't1', ownerType: 'tenant', ownerId: 't1' } as const
    expect((await store.getWallet?.(ref))?.balanceNanoUsd).toBe(-4_000_000n)
  })

  /** A debit on a wallet that does not exist is refused, and leaves no entry, no wallet and no event. */
  it('refuses a debit on a wallet that does not exist', async () => {
    const { actions, store, audits } = await boot()
    const error = await actions
      .adjustBalance(adjust({ amount: { nanoUsd: '-1000000' } }))
      .catch((e: unknown): unknown => e)
    expect(refusal(error).code).toBe('AI_TOKENS_INSUFFICIENT_CREDITS')
    const ref = { tenantId: 't1', ownerType: 'tenant', ownerId: 't1' } as const
    expect(await store.getWallet?.(ref)).toBeNull()
    expect((await store.listEntries?.(ref, { limit: 10 }))?.entries).toHaveLength(0)
    expect(audits).toHaveLength(0)
  })

  /** A positive amount credits. */
  it('writes a positive adjustment in credits', async () => {
    const { actions } = await boot()
    const view = await actions.adjustBalance(adjust({ amount: { credits: '1.5' } }))
    expect(view).toMatchObject({ amountNanoUsd: '1500000' })
  })

  /** Both ends of int64 are accepted. */
  it('accepts the int64 edges on nano-USD', async () => {
    const { actions } = await boot()
    await expect(
      actions.adjustBalance(adjust({ amount: { nanoUsd: INT64_MAX }, idempotencyKey: 'hi' }))
    ).resolves.toMatchObject({ amountNanoUsd: INT64_MAX })
    await expect(
      actions.adjustBalance(adjust({ amount: { nanoUsd: INT64_MIN }, idempotencyKey: 'lo' }))
    ).resolves.toMatchObject({ amountNanoUsd: INT64_MIN })
  })

  /** A replay records no second event. */
  it('replays a repeated key without a second event', async () => {
    const { actions, audits } = await boot()
    const first = await actions.adjustBalance(adjust())
    expect(await actions.adjustBalance(adjust())).toEqual(first)
    expect(audits).toHaveLength(1)
  })

  /** A failing audit sink does not fail the action. */
  it('survives a throwing audit sink', async () => {
    const { actions, rejected } = await boot({ throwing: true })
    await expect(actions.adjustBalance(adjust())).resolves.toMatchObject({ kind: 'adjustment' })
    expect(rejected).toEqual(['ai_tokens.audit'])
  })

  /** Without wallets nothing is called. */
  it('refuses as a disabled feature when wallets are off', async () => {
    const { actions, calls } = await boot({ wallets: false })
    const error = await actions.adjustBalance(adjust()).catch((e: unknown): unknown => e)
    expect(refusal(error)).toEqual({
      code: 'AI_TOKENS_FEATURE_DISABLED',
      argument: undefined,
      feature: 'wallets'
    })
    expect(calls()).toBe(0)
  })

  /** Each refusal names the member, calls no store and records no event. */
  it.each(named([...COMMON_REFUSALS, ...ADJUST_REFUSALS]))(
    'refuses %s given %s as invalid input before any call',
    async (member, _what, value, named) => {
      const { actions, calls, audits } = await boot()
      const error = await actions
        .adjustBalance(adjust({ [member]: value }))
        .catch((e: unknown): unknown => e)
      expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: named })
      expect(calls()).toBe(0)
      expect(audits).toHaveLength(0)
    }
  )
})
