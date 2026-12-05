/**
 * @fileoverview Pins how `record()` treats a second call with an idempotency key the ledger already
 * holds: calls with one key run one at a time, a `meter()` retry records no second duration, and a replay, a keyless call and a
 * store failure must not move a budget, wallet, event, metric or content store a second time.
 * @layer server
 */
import { makeFullStore } from '../../../test/fakes/full-store'
import type { NewUsageRecord, UsageRecord } from '../../shared'
import { providerPresets } from '../config/provider-presets'
import { AiTokensException } from '../errors'
import { KeyedSerial } from '../utils/keyed-serial'
import { computePayloadHash } from '../utils/payload-hash'
import { defined } from '../../../test/fakes/defined'
import { heard } from '../../../test/fakes/settled'
import {
  CONTENT,
  CONTEXT,
  OCCURRED_AT,
  RAW,
  SCOPE,
  boot
} from '../../../test/fakes/metering-replay-fixtures'
import type { Booted } from '../../../test/fakes/metering-replay-fixtures'

describe('record(): calls with one idempotency key run one at a time', () => {
  /** Record the serializer the next calls run on. */
  function watchSerializer(): jest.SpyInstance {
    return jest.spyOn(KeyedSerial.prototype, 'run')
  }

  /** The number of keys with a call in flight in the serializer a service ran its calls on. */
  function inflight(run: jest.SpyInstance): number {
    const serializer: unknown = run.mock.contexts[0]
    return serializer instanceof KeyedSerial ? serializer.size : -1
  }

  afterEach(() => {
    jest.restoreAllMocks()
  })

  /**
   * Two simultaneous calls with one key would both miss the lookup and both append. Running them in
   * turn makes the second one a replay of the first, so the effects happen once and both calls
   * return the same record.
   */
  it('produces one set of effects and one record for two concurrent calls', async () => {
    const booted = await boot()
    const serializer = watchSerializer()
    const call = (): Promise<UsageRecord> =>
      booted.metering.record({
        usage: RAW,
        preset: providerPresets.openaiChat,
        context: CONTEXT,
        content: CONTENT,
        occurredAt: OCCURRED_AT
      })

    const [a, b] = await Promise.all([call(), call()])

    expect(b.id).toBe(a.id)
    const [status] = await booted.budgets.status('t', SCOPE)
    expect(status?.spent.count).toBe(1)
    expect(booted.probe.events.filter((type) => type === 'ai_tokens.usage.recorded')).toHaveLength(
      1
    )
    expect(booted.probe.telemetry).toBe(1)
    expect(booted.probe.content).toBe(2)
    expect(inflight(serializer)).toBe(0)
  })

  /** The second call never inherits the first one's failure. */
  it('records normally when the call ahead of it failed before appending', async () => {
    const booted = await boot()
    const serializer = watchSerializer()
    const failing = heard(
      booted.metering.record({
        usage: { ...RAW, model: 'unpriced-model' },
        preset: providerPresets.openaiChat,
        context: CONTEXT
      })
    )
    const following = heard(
      booted.metering.record({ usage: RAW, preset: providerPresets.openaiChat, context: CONTEXT })
    )

    await expect(failing).rejects.toBeInstanceOf(AiTokensException)
    const record = await following
    expect(record.model).toBe('gpt-5-mini')
    expect(await booted.ledger.query({ tenantId: 't' })).toHaveLength(1)
    expect(inflight(serializer)).toBe(0)
  })

  /** Calls with different keys, and the same key in another tenant, never queue behind each other. */
  it('lets calls with other keys run while one waits', async () => {
    const booted = await boot()
    const serializer = watchSerializer()
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const find = jest.spyOn(booted.ledger, 'findByIdempotencyKey')
    find.mockImplementationOnce(async () => {
      await gate
      return null
    })

    const held = heard(
      booted.metering.record({
        usage: RAW,
        preset: providerPresets.openaiChat,
        context: { ...CONTEXT, idempotencyKey: 'held' }
      })
    )
    const other = await booted.metering.record({
      usage: RAW,
      preset: providerPresets.openaiChat,
      context: { ...CONTEXT, idempotencyKey: 'other' }
    })

    expect(other.idempotencyKey).toBe('other')
    expect(inflight(serializer)).toBe(1)
    release()
    await held
    expect(inflight(serializer)).toBe(0)
  })

  /** The map holds only keys with a call in flight, however the call ends. */
  it.each([
    ['succeeds', undefined],
    ['is rejected by the store', new Error('store down')]
  ])('holds no key once a call that %s has settled', async (_name, failure) => {
    const booted = await boot()
    const serializer = watchSerializer()
    if (failure !== undefined) jest.spyOn(booted.ledger, 'append').mockRejectedValueOnce(failure)
    await booted.metering
      .record({ usage: RAW, preset: providerPresets.openaiChat, context: CONTEXT })
      .catch(() => undefined)
    expect(inflight(serializer)).toBe(0)
  })

  /** A call that fails validation before any lookup also leaves nothing behind. */
  it('holds no key once a call that throws has settled', async () => {
    const booted = await boot()
    const serializer = watchSerializer()
    await expect(
      booted.metering.record({
        usage: { not: 'usage' },
        preset: providerPresets.openaiChat,
        context: CONTEXT
      })
    ).rejects.toBeInstanceOf(AiTokensException)
    expect(inflight(serializer)).toBe(0)
  })
})

describe('meter(): a retry', () => {
  /** The duration metric belongs to the call that did the work, not to a replay of it. */
  it('records no duration for a replay', async () => {
    const booted = await boot()
    const run = (): Promise<unknown> =>
      booted.metering.meter(
        () => Promise.resolve(RAW),
        { ...CONTEXT, preset: providerPresets.openaiChat },
        (response) => response
      )

    await run()
    await run()

    expect(booted.probe.durations).toBe(1)
  })
})

describe('record(): what a replay, a keyless call and a store failure must not do', () => {
  /** The first call under the key, with a fixed `occurredAt`, so a later call can repeat or differ from it. */
  function first(booted: Booted): Promise<UsageRecord> {
    return booted.metering.record({
      usage: RAW,
      preset: providerPresets.openaiChat,
      context: CONTEXT,
      occurredAt: OCCURRED_AT
    })
  }

  /** Make the next `findByIdempotencyKey` miss, so the call reaches `append` even though the key is stored. */
  function missTheLookup(booted: Booted): void {
    jest.spyOn(booted.ledger, 'findByIdempotencyKey').mockResolvedValueOnce(null)
  }

  /** Without a key there is nothing to serialize on, so a held call never delays another. */
  it('does not queue a call without a key behind another call without a key', async () => {
    const booted = await boot()
    const { idempotencyKey: _unused, ...keyless } = CONTEXT
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    jest.spyOn(booted.ledger, 'append').mockImplementationOnce(async () => {
      await gate
      throw new Error('held call abandoned')
    })
    const held = booted.metering
      .record({ usage: RAW, preset: providerPresets.openaiChat, context: keyless })
      .catch(() => undefined)

    const waited = new Promise<'waited'>((resolve) =>
      setTimeout(() => {
        resolve('waited')
      }, 300)
    )
    const other = await Promise.race([
      booted.metering.record({ usage: RAW, preset: providerPresets.openaiChat, context: keyless }),
      waited
    ])

    release()
    await held
    expect(other).not.toBe('waited')
  })

  /**
   * The payload hash covers the model the response carried, so the stored model, which `baseModel`
   * may have named, does not change what an earlier row is compared against. Read at the store
   * boundary, because a same-version retry is decided by the lookup and never reaches the hash.
   */
  it.each([
    [
      'names an empty model after baseModel',
      { usage: { inputTokens: 1000, outputTokens: 500 } },
      providerPresets.bedrock,
      { baseModel: 'claude-sonnet-4-5' },
      ''
    ],
    [
      'keeps the model the response carried',
      RAW,
      providerPresets.openaiChat,
      { baseModel: 'gpt-5-mini' },
      'gpt-5-mini'
    ]
  ])(
    'hashes the response model when record() %s',
    async (_name, usage, preset, extra, hashedModel) => {
      const store = makeFullStore()
      const seen: { record: NewUsageRecord; hash: string }[] = []
      const append = store.append.bind(store)
      store.append = (record, hash, chain): Promise<UsageRecord> => {
        seen.push({ record, hash })
        return append(record, hash, chain)
      }
      const booted = await boot(false, store)

      await booted.metering.record({
        usage,
        preset,
        context: { ...CONTEXT, ...extra, enforce: false },
        occurredAt: OCCURRED_AT
      })

      const call = seen[0]
      expect(call?.hash).toBe(computePayloadHash({ ...defined(call).record, model: hashedModel }))
    }
  )

  /** A replay resolved from the store's conflict did no work, so it has no duration to record. */
  it('records no duration for a meter() replay that the store reported as a conflict', async () => {
    const booted = await boot()
    const run = (): Promise<unknown> =>
      booted.metering.meter(
        () => Promise.resolve(RAW),
        { ...CONTEXT, preset: providerPresets.openaiChat },
        (response) => response
      )
    await run()
    await new Promise((resolve) => setTimeout(resolve, 5))
    missTheLookup(booted)

    await run()

    expect(booted.probe.durations).toBe(1)
  })

  /** Only the idempotency conflict is resolved against the stored row; a failing store reaches the caller as it is. */
  it('lets a generic store failure through even when the key is stored', async () => {
    const booted = await boot()
    await first(booted)
    const failure = new Error('store down')
    missTheLookup(booted)
    jest.spyOn(booted.ledger, 'append').mockRejectedValueOnce(failure)

    await expect(first(booted)).rejects.toBe(failure)
  })

  /** Nor is every typed error the idempotency conflict. */
  it('lets another typed error through even when the key is stored', async () => {
    const booted = await boot()
    await first(booted)
    const failure = new AiTokensException('AI_TOKENS_STORE_ERROR')
    missTheLookup(booted)
    jest.spyOn(booted.ledger, 'append').mockRejectedValueOnce(failure)

    await expect(first(booted)).rejects.toBe(failure)
  })
})
