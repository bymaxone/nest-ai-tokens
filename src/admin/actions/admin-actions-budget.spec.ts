/**
 * @fileoverview The budget actions of the admin plane: what a save, a removal and a rotation accept, what they refuse before the store is
 * written, that the service's own audit event is the only one recorded, and that a window that cannot be read after the write leaves the
 * write standing with `status: null` and one log line.
 * @layer test
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { IAiTokensStore } from '@bymax-one/nest-ai-tokens'
import { makeFullStore } from '../../../test/fakes/full-store'
import { markCallerRefusal } from '../../shared/utils/caller-refusal'
import type { MeteringContext } from '../../server/interfaces/metering-context.interface'
import type { BudgetService } from '../../server/services/budget.service'
import type { Harness } from '../../../test/fakes/admin-budget-harness'
import { boot, named, refusal, refused, save } from '../../../test/fakes/admin-budget-harness'

describe('budget actions: upsertBudget', () => {
  /** A save creates the budget and answers with its figures and the status of the window it is in. */
  it('stores a budget and answers with its status', async () => {
    const { actions, audits, store } = await boot()
    const view = await actions.upsertBudget(save({ features: ['chat'], policy: 'throttle' }))
    expect(view).toMatchObject({
      scope: { type: 'user', id: 'u1' },
      features: ['chat'],
      limit: { nanoUsd: '10000000000', tokens: null, count: null },
      window: 'day',
      policy: 'throttle',
      status: { spent: { nanoUsd: '0', tokens: 0, count: 0 }, usedFraction: 0 }
    })
    expect(await store.findBudgetById?.({ tenantId: 't1', id: view.id })).not.toBeNull()
    expect(named(audits)).toEqual(['ai_tokens.budget.upserted'])
  })

  /** The largest count the `Int` column holds is a cap a save keeps. */
  it('keeps a count cap of 2147483647', async () => {
    const { actions } = await boot()
    const view = await actions.upsertBudget(save({ limit: { count: 2_147_483_647 } }))
    expect(view.limit.count).toBe(2_147_483_647)
  })

  /** A save with an id replaces the budget: what it omits is cleared, not kept (the documented contract of `id`). */
  it('replaces the budget with the given id: omitted members are cleared', async () => {
    const { actions, store } = await boot()
    const anchor = new Date('2026-01-01T00:00:00.000Z')
    await actions.upsertBudget(
      save({
        id: 'b-1',
        features: ['chat'],
        limit: { amount: { nanoUsd: '5' }, tokens: 9, count: 3 },
        anchorAt: anchor,
        expiresAt: new Date('2099-01-01T00:00:00.000Z'),
        softThresholds: [0.9],
        policy: 'throttle'
      })
    )
    const view = await actions.upsertBudget(save({ id: 'b-1', limit: { count: 1 } }))
    expect(view).toMatchObject({
      features: [],
      limit: { nanoUsd: null, tokens: null, count: 1 },
      anchorAt: null,
      expiresAt: null,
      softThresholds: [0.8, 1],
      policy: 'block'
    })
    const kept = await store.findBudgetById?.({ tenantId: 't1', id: 'b-1' })
    expect([kept?.anchorAt, kept?.expiresAt, kept?.features ?? []]).toEqual([
      undefined,
      undefined,
      []
    ])
  })

  /** The dates a save may carry are kept as given. */
  it('keeps an anchor and an expiry', async () => {
    const { actions } = await boot()
    const anchorAt = new Date(Date.now() - 3_600_000)
    const expiresAt = new Date(Date.now() + 86_400_000)
    const view = await actions.upsertBudget(save({ anchorAt, expiresAt, softThresholds: [0.5] }))
    expect(view).toMatchObject({
      anchorAt: anchorAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      softThresholds: [0.5]
    })
  })

  /** Parameters that are not an object are refused before anything is read. */
  it.each([
    ['null', null],
    ['an array', []],
    ['a text', 'x']
  ])('refuses %s as the parameters', async (_name, given) => {
    const { actions, writes } = await boot()
    const error = await refused(actions.upsertBudget(given))
    expect(refusal(error).code).toBe('AI_TOKENS_INVALID_QUERY')
    expect(writes).toEqual([])
  })

  /** A cap written in credits is converted at the module's rate, as a grant is, and the view shows both figures. */
  it('reads a cap written in credits at the rate of the wallets', async () => {
    const { actions } = await boot({}, { wallets: 1_000_000n })
    const view = await actions.upsertBudget(save({ limit: { amount: { credits: '12.5' } } }))
    expect(view.limit).toMatchObject({ nanoUsd: '12500000', credits: '12.500000' })
  })

  /** With wallets off a credit is worth nothing the module knows, so a cap in credits is refused and one in nano-USD is kept. */
  it('refuses a cap in credits while wallets are off and keeps one in nano-USD', async () => {
    const { actions, writes } = await boot()
    const error = await refused(actions.upsertBudget(save({ limit: { amount: { credits: '1' } } })))
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'limit.amount' })
    expect(writes).toEqual([])
    const view = await actions.upsertBudget(save({ limit: { amount: { nanoUsd: '7' } } }))
    expect(view.limit).toMatchObject({ nanoUsd: '7', credits: null })
  })

  /** A cap of zero credits is a hard block too. */
  it('keeps a cap of zero written in credits', async () => {
    const { actions } = await boot({}, { wallets: 1_000_000n })
    const view = await actions.upsertBudget(save({ limit: { amount: { credits: '0' } } }))
    expect(view.limit).toMatchObject({ nanoUsd: '0', credits: '0.000000' })
  })

  /** A zero cap is a hard block, never an absent one. */
  it('keeps a limit of zero', async () => {
    const { actions } = await boot()
    const view = await actions.upsertBudget(
      save({ limit: { amount: { nanoUsd: '0' }, tokens: 0 } })
    )
    expect(view.limit).toMatchObject({ nanoUsd: '0', tokens: 0, count: null })
  })

  /** The same id changes the budget it names and keeps the id. */
  it('changes the budget with the given id', async () => {
    const { actions } = await boot()
    const first = await actions.upsertBudget(save({ id: 'b-1' }))
    const second = await actions.upsertBudget(save({ id: 'b-1', limit: { count: 5 } }))
    expect([first.id, second.id]).toEqual(['b-1', 'b-1'])
    expect(second.limit).toMatchObject({ nanoUsd: null, count: 5 })
  })

  /** A budget of another tenant is not one a save can take over: it is refused, nothing is audited and the other tenant's budget is unchanged. */
  it('refuses the id of another tenant and leaves that budget as it was', async () => {
    const { actions, audits, store } = await boot()
    await actions.upsertBudget(save({ id: 'b-1', tenantId: 't2', limit: { count: 7 } }))
    audits.length = 0
    const error = await refused(actions.upsertBudget(save({ id: 'b-1' })))
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'id' })
    expect(audits).toEqual([])
    const kept = await store.findBudgetById?.({ tenantId: 't2', id: 'b-1' })
    expect([kept?.limitCount, kept?.limitNanoUsd]).toEqual([7, undefined])
  })

  /** A parameter of the wrong form is refused naming it, with no store write, no window read and no event. */
  it.each([
    ['an unknown member', { extra: 1 }, 'extra'],
    ['a missing tenant', { tenantId: undefined }, 'tenantId'],
    ['a missing actor', { actor: undefined }, 'actor'],
    ['a scope of an unknown kind', { scope: { type: 'org', id: 'x' } }, 'scope.type'],
    ['a scope with another member', { scope: { type: 'user', id: 'x', y: 1 } }, 'scope'],
    ['a limit that is text', { limit: 'x' }, 'limit'],
    ['a scope that is null', { scope: null }, 'scope'],
    ['soft thresholds that are not a list', { softThresholds: 0.5 }, 'softThresholds'],
    ['a custom window that is a list', { window: [] }, 'window'],
    ['a limit with another member', { limit: { amount: { nanoUsd: '1' }, cap: 1 } }, 'limit'],
    ['a nanoUsd member directly in a limit', { limit: { nanoUsd: '1' } }, 'limit'],
    ['a negative cap', { limit: { amount: { nanoUsd: '-1' } } }, 'limit.amount'],
    ['a negative cap written in credits', { limit: { amount: { credits: '-1' } } }, 'limit.amount'],
    ['a cap written as a number', { limit: { amount: 5 } }, 'limit.amount'],
    [
      'an amount with both members',
      { limit: { amount: { nanoUsd: '1', credits: '1' } } },
      'limit.amount'
    ],
    ['an amount number inside nanoUsd', { limit: { amount: { nanoUsd: 5 } } }, 'limit.amount'],
    [
      'a cap in credits that is not a whole nano-USD',
      { limit: { amount: { credits: '0.0000001' } } },
      'limit.amount'
    ],
    ['a fractional token cap', { limit: { tokens: 1.5 } }, 'limit.tokens'],
    ['a negative count cap', { limit: { count: -1 } }, 'limit.count'],
    ['a count cap above the Int column', { limit: { count: 2_147_483_648 } }, 'limit.count'],
    ['a window of an unknown kind', { window: 'year' }, 'window'],
    ['a custom window of text', { window: { customSeconds: '60' } }, 'window'],
    ['a features list that is not a list', { features: 'chat' }, 'features'],
    ['a threshold that is not a number', { softThresholds: ['0.5'] }, 'softThresholds'],
    ['a policy of an unknown kind', { policy: 'deny' }, 'policy'],
    ['an invalid anchor', { anchorAt: new Date(Number.NaN) }, 'anchorAt'],
    ['an invalid expiry', { expiresAt: new Date(Number.NaN) }, 'expiresAt'],
    ['an id that is not text', { id: 5 }, 'id'],
    ['a scope id that is not text', { scope: { type: 'user', id: 5 } }, 'scope.id'],
    ['a feature that is not text', { features: [1] }, 'features'],
    ['a features list with a hole', { features: new Array<string>(1) }, 'features'],
    ['a thresholds list with a hole', { softThresholds: new Array<number>(1) }, 'softThresholds'],
    ['thresholds with one that is not a number', { softThresholds: [0.5, '1'] }, 'softThresholds']
  ])('refuses %s', async (_name, over, argument) => {
    const { actions, writes, audits, reads } = await boot()
    const error = await refused(actions.upsertBudget(save(over)))
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument })
    expect([writes, audits, reads]).toEqual([[], [], []])
  })

  /** A value the service judges is refused by the service, with no write, no event and no window read. */
  it.each([
    ['a save with no cap', { limit: {} }, 'limit'],
    ['a threshold out of range', { softThresholds: [2] }, 'softThresholds'],
    ['a custom window of zero seconds', { window: { customSeconds: 0 } }, 'window.customSeconds']
  ])('answers %s as a bad query', async (_name, over, argument) => {
    const { actions, writes, audits, reads } = await boot()
    const error = await refused(actions.upsertBudget(save(over)))
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument })
    expect([writes, audits, reads]).toEqual([[], [], []])
  })

  /** A module without budgets refuses before reading the parameters. */
  it('is disabled while budgets are off', async () => {
    const { actions, writes } = await boot({}, { budgets: false })
    const error = await refused(actions.upsertBudget(save()))
    expect(refusal(error).code).toBe('AI_TOKENS_FEATURE_DISABLED')
    const body = (error as AiTokensException).getResponse() as {
      error: { details?: { feature?: unknown } }
    }
    expect(body.error.details).toEqual({ feature: 'budgets' })
    expect(writes).toEqual([])
  })

  /** A module whose budget service is not there refuses as one with budgets off does. */
  it('is disabled while the budget service is missing', async () => {
    const { actions, writes } = await boot()
    Reflect.set(Reflect.get(actions, 'budget') as object, 'budgets', null)
    const error = await refused(actions.upsertBudget(save()))
    expect(refusal(error).code).toBe('AI_TOKENS_FEATURE_DISABLED')
    expect(writes).toEqual([])
  })

  /** A module whose read options turn budgets off refuses even with the service present. */
  it('is disabled while the read options say budgets are off', async () => {
    const { actions, writes } = await boot()
    Reflect.set(Reflect.get(actions, 'budget') as object, 'read', { budgets: { enabled: false } })
    const error = await refused(actions.upsertBudget(save()))
    expect(refusal(error).code).toBe('AI_TOKENS_FEATURE_DISABLED')
    expect(writes).toEqual([])
  })
})

describe('budget actions: a cap of 0', () => {
  const CONTEXT: MeteringContext = {
    tenantId: 't1',
    scope: { type: 'user', id: 'u1' },
    feature: 'chat'
  }

  /** Whether a call of `delta` is admitted by a budget saved with `over`. */
  async function admitted(
    over: Record<string, unknown>,
    delta: { nanoUsd: bigint; tokens: number; count: number }
  ): Promise<boolean> {
    const { actions } = await boot()
    await actions.upsertBudget(save(over))
    const budgets = (Reflect.get(actions, 'budget') as { budgets: BudgetService }).budgets
    try {
      await budgets.consume(CONTEXT, delta)
      return true
    } catch {
      return false
    }
  }

  it.each([
    ['a count cap of 0 under policy block', { limit: { count: 0 }, policy: 'block' }, false],
    [
      'a cost cap of 0 under policy block',
      { limit: { amount: { nanoUsd: '0' } }, policy: 'block' },
      false
    ],
    ['a count cap of 0 under policy allow', { limit: { count: 0 }, policy: 'allow' }, true],
    ['a count cap of 0 under policy throttle', { limit: { count: 0 }, policy: 'throttle' }, true]
  ])('%s: a call that spends is admitted: %s', async (_name, over, expected) => {
    expect(await admitted(over, { nanoUsd: 5n, tokens: 1, count: 1 })).toBe(expected)
  })

  it('does not refuse a call that spends nothing in the dimension capped at 0', async () => {
    const over = { limit: { amount: { nanoUsd: '0' } }, policy: 'block' }
    expect(await admitted(over, { nanoUsd: 0n, tokens: 1, count: 1 })).toBe(true)
  })
})

describe('budget actions: a window that cannot be read', () => {
  const figures = { limit: { nanoUsd: '10000000000' }, window: 'day', policy: 'block' }

  /** The write stands and is audited once, the answer carries the figures without a status, and one line names only the budget id. */
  async function expectWritten(
    harness: Harness,
    run: () => Promise<{ id: string; status: unknown } & Record<string, unknown>>
  ): Promise<void> {
    const view = await run()
    expect(view).toMatchObject({ ...figures, status: null })
    expect(harness.audits).toHaveLength(1)
    expect(harness.logged).toHaveLength(1)
    expect(harness.logged[0]).toEqual({
      budgetId: view.id,
      event: 'AI_TOKENS_ADMIN_BUDGET_STATUS_UNAVAILABLE',
      message: 'the window of a budget could not be read'
    })
  }

  it('answers with status null when the read throws', async () => {
    const harness = await boot({ getWindow: () => Promise.reject(new Error('down')) })
    await expectWritten(harness, () => harness.actions.upsertBudget(save()))
  })

  it('answers with status null when the read runs past the bound', async () => {
    const harness = await boot(
      { getWindow: () => new Promise<never>(() => undefined) },
      { timeoutMs: 20 }
    )
    await expectWritten(harness, () => harness.actions.upsertBudget(save()))
  })

  it('answers with status null when the store has no getWindow', async () => {
    const harness = await boot()
    harness.later.getWindow = undefined
    await expectWritten(harness, () => harness.actions.upsertBudget(save()))
  })

  it('answers a rotation with status null as well', async () => {
    const harness = await boot({ getWindow: () => Promise.reject(new Error('down')) })
    const { id } = await harness.actions.upsertBudget(save({ id: 'b-1' }))
    harness.audits.length = 0
    harness.logged.length = 0
    expect(id).toBe('b-1')
    await expectWritten(harness, () =>
      harness.actions.rotateBudgetWindow({ tenantId: 't1', budgetId: 'b-1', actor: 'op-1' })
    )
  })

  /** A window with no row is not a failure: it shows zero spend and logs nothing. */
  it('shows zero spend for a window with no row', async () => {
    const harness = await boot()
    const view = await harness.actions.upsertBudget(save())
    expect(view.status).not.toBeNull()
    expect(harness.logged).toEqual([])
  })
})

describe('budget actions: removeBudget', () => {
  it('removes a budget of the tenant and records one event', async () => {
    const { actions, audits, store } = await boot()
    await actions.upsertBudget(save({ id: 'b-1' }))
    audits.length = 0
    const answer = await actions.removeBudget({ tenantId: 't1', budgetId: 'b-1', actor: 'op-1' })
    expect(answer).toEqual({ budgetId: 'b-1', removed: true })
    expect(await store.findBudgetById?.({ tenantId: 't1', id: 'b-1' })).toBeNull()
    expect(named(audits)).toEqual(['ai_tokens.budget.removed'])
    expect((audits[0]?.data as { actor?: string }).actor).toBe('op-1')
  })

  /** An unknown id and another tenant's id answer alike: nothing is removed, written or audited. */
  it.each([
    ['an unknown id', 'nope', 't1'],
    ['the id of another tenant', 'b-2', 't1']
  ])('answers %s as not removed', async (_name, budgetId, tenantId) => {
    const { actions, audits, writes, store } = await boot()
    await actions.upsertBudget(save({ id: 'b-2', tenantId: 't2' }))
    writes.length = 0
    audits.length = 0
    const answer = await actions.removeBudget({ tenantId, budgetId, actor: 'op-1' })
    expect(answer).toEqual({ budgetId, removed: false })
    expect([writes, audits]).toEqual([[], []])
    expect(await store.findBudgetById?.({ tenantId: 't2', id: 'b-2' })).not.toBeNull()
  })

  /** The answer is the service's own: a budget that is gone when the service reads it is not removed, written or audited. */
  it('answers not removed when the budget is gone before the service reads it', async () => {
    const { actions, audits, writes } = await boot({
      findBudgetById: () => Promise.resolve(null)
    })
    const answer = await actions.removeBudget({ tenantId: 't1', budgetId: 'b-1', actor: 'op-1' })
    expect(answer).toEqual({ budgetId: 'b-1', removed: false })
    expect([writes, audits]).toEqual([[], []])
  })

  it.each([
    ['an unknown member', { extra: 1 }, 'extra'],
    ['a missing tenant', { tenantId: undefined }, 'tenantId'],
    ['a missing budget id', { budgetId: undefined }, 'budgetId'],
    ['a missing actor', { actor: undefined }, 'actor']
  ])('refuses %s', async (_name, over, argument) => {
    const { actions, writes, audits } = await boot()
    const given = { tenantId: 't1', budgetId: 'b-1', actor: 'op-1', ...over }
    const error = await refused(actions.removeBudget(given))
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument })
    expect([writes, audits]).toEqual([[], []])
  })

  it('is disabled while budgets are off', async () => {
    const { actions } = await boot({}, { budgets: false })
    const error = await refused(actions.removeBudget({ tenantId: 't1', budgetId: 'b', actor: 'a' }))
    expect(refusal(error).code).toBe('AI_TOKENS_FEATURE_DISABLED')
  })
})

describe('budget actions: rotateBudgetWindow', () => {
  const START = new Date(Math.floor((Date.now() - 3_600_000) / 1000) * 1000)

  /** A rotation re-anchors the budget at the given start and answers with the stored budget and its new window. */
  it('re-anchors the budget and answers with its new window', async () => {
    const { actions, audits } = await boot()
    await actions.upsertBudget(save({ id: 'b-1', window: 'day' }))
    audits.length = 0
    const view = await actions.rotateBudgetWindow({
      tenantId: 't1',
      budgetId: 'b-1',
      newWindowStart: START,
      actor: 'op-1'
    })
    expect(view).toMatchObject({ id: 'b-1', anchorAt: START.toISOString() })
    expect(view.status?.windowStart).toBe(START.toISOString())
    expect(named(audits)).toEqual(['ai_tokens.budget.rotated'])
    expect((audits[0]?.data as { actor?: string }).actor).toBe('op-1')
  })

  /** A start later than now is refused naming it, with no write and no event; now itself and the past are accepted. */
  describe('with the admin clock held at one instant', () => {
    const NOW = new Date('2026-06-01T12:00:00.000Z')

    /** A module with one budget saved, then the clock held at `NOW`. */
    async function held(): Promise<Harness> {
      const harness = await boot()
      await harness.actions.upsertBudget(save({ id: 'b-1', window: 'day' }))
      harness.audits.length = 0
      harness.writes.length = 0
      const context = Reflect.get(harness.actions, 'budget') as { read: object }
      Reflect.set(context.read, 'now', () => new Date(NOW))
      return harness
    }

    it.each([
      ['now itself', 0],
      ['an hour ago', -3_600_000]
    ])('accepts %s', async (_name, offset) => {
      const { actions } = await held()
      const start = new Date(NOW.getTime() + offset)
      const view = await actions.rotateBudgetWindow({
        tenantId: 't1',
        budgetId: 'b-1',
        newWindowStart: start,
        actor: 'op-1'
      })
      expect(view.anchorAt).toBe(start.toISOString())
    })

    it('refuses a start one millisecond after now, with no write and no event', async () => {
      const { actions, writes, audits } = await held()
      const error = await refused(
        actions.rotateBudgetWindow({
          tenantId: 't1',
          budgetId: 'b-1',
          newWindowStart: new Date(NOW.getTime() + 1),
          actor: 'op-1'
        })
      )
      expect(refusal(error)).toEqual({
        code: 'AI_TOKENS_INVALID_QUERY',
        argument: 'newWindowStart'
      })
      expect([writes, audits]).toEqual([[], []])
    })
  })

  describe('what a rotation does to the spend of the current window', () => {
    const SPEND = { nanoUsd: 100n, tokens: 0, count: 0 }

    /** One budget saved, the admin clock held at `now` and `spend` written on the window that starts at `spentAt`. */
    async function spent(window: 'day' | 'month', now: Date, spentAt: Date): Promise<Harness> {
      const harness = await boot()
      await harness.actions.upsertBudget(
        save({ id: 'b-1', window, limit: { amount: { nanoUsd: '100' } }, policy: 'block' })
      )
      const context = Reflect.get(harness.actions, 'budget') as { read: object }
      Reflect.set(context.read, 'now', () => new Date(now))
      await harness.store.adjustWindow?.('b-1', spentAt, SPEND)
      return harness
    }

    /** Whether the guard admits a call that spends the whole cap, at `at`. */
    async function admits(harness: Harness, at: Date): Promise<boolean> {
      const budgets = (Reflect.get(harness.actions, 'budget') as { budgets: BudgetService }).budgets
      try {
        await budgets.consume(
          { tenantId: 't1', scope: { type: 'user', id: 'u1' }, feature: 'chat' },
          SPEND,
          at
        )
        return true
      } catch {
        return false
      }
    }

    it('starts the spend again from zero when a month budget is rotated to a past mid-month date', async () => {
      const now = new Date('2026-12-15T00:00:00.000Z')
      const harness = await spent('month', now, new Date('2026-12-01T00:00:00.000Z'))
      expect(await admits(harness, now)).toBe(false)
      const view = await harness.actions.rotateBudgetWindow({
        tenantId: 't1',
        budgetId: 'b-1',
        newWindowStart: new Date('2026-11-10T00:00:00.000Z'),
        actor: 'op-1'
      })
      expect(view.status).toMatchObject({
        windowStart: '2026-12-10T00:00:00.000Z',
        spent: { nanoUsd: '0' }
      })
      expect(await admits(harness, now)).toBe(true)
    })

    it('keeps the spend when a day budget is rotated to an earlier midnight', async () => {
      const now = new Date('2026-12-15T12:00:00.000Z')
      const harness = await spent('day', now, new Date('2026-12-15T00:00:00.000Z'))
      const view = await harness.actions.rotateBudgetWindow({
        tenantId: 't1',
        budgetId: 'b-1',
        newWindowStart: new Date('2026-12-14T00:00:00.000Z'),
        actor: 'op-1'
      })
      expect(view.status).toMatchObject({
        windowStart: '2026-12-15T00:00:00.000Z',
        spent: { nanoUsd: '100' }
      })
      expect(await admits(harness, now)).toBe(false)
    })
  })

  /** An unknown id and another tenant's id are refused alike, with no write and no event. */
  it.each([
    ['an unknown id', 'nope'],
    ['the id of another tenant', 'b-2']
  ])('refuses %s', async (_name, budgetId) => {
    const { actions, audits, writes } = await boot()
    await actions.upsertBudget(save({ id: 'b-2', tenantId: 't2' }))
    writes.length = 0
    audits.length = 0
    const error = await refused(
      actions.rotateBudgetWindow({ tenantId: 't1', budgetId, actor: 'op-1' })
    )
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'budgetId' })
    expect([writes, audits]).toEqual([[], []])
  })

  /** The two writes of a rotation: a repeat with the same start completes one whose second write failed. */
  it('is completed by a repeat with the same start after the second write failed once', async () => {
    let failed = false
    const starts: unknown[][] = []
    const inner = makeFullStore()
    const harness = await boot({
      setWindowStart: (...args: Parameters<NonNullable<IAiTokensStore['setWindowStart']>>) => {
        if (!failed) {
          failed = true
          return Promise.reject(new Error('down'))
        }
        starts.push(args)
        return inner.setWindowStart?.(...args)
      }
    })
    await harness.actions.upsertBudget(save({ id: 'b-1', window: 'day' }))
    harness.audits.length = 0
    const given = { tenantId: 't1', budgetId: 'b-1', newWindowStart: START, actor: 'op-1' }
    await expect(harness.actions.rotateBudgetWindow(given)).rejects.toThrow()
    expect(harness.audits).toEqual([])
    const view = await harness.actions.rotateBudgetWindow(given)
    expect(view.anchorAt).toBe(START.toISOString())
    expect(starts).toHaveLength(1)
    expect(starts[0]).toEqual([{ tenantId: 't1', id: 'b-1' }, START])
    expect(named(harness.audits)).toEqual(['ai_tokens.budget.rotated'])
  })

  it.each([
    ['an unknown member', { extra: 1 }, 'extra'],
    ['a missing tenant', { tenantId: undefined }, 'tenantId'],
    ['a missing budget id', { budgetId: undefined }, 'budgetId'],
    ['a missing actor', { actor: undefined }, 'actor'],
    ['a start that is not a date', { newWindowStart: 'now' }, 'newWindowStart']
  ])('refuses %s', async (_name, over, argument) => {
    const { actions, writes, audits } = await boot()
    const given = { tenantId: 't1', budgetId: 'b-1', actor: 'op-1', ...over }
    const error = await refused(actions.rotateBudgetWindow(given))
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument })
    expect([writes, audits]).toEqual([[], []])
  })

  it('is disabled while budgets are off', async () => {
    const { actions } = await boot({}, { budgets: false })
    const error = await refused(
      actions.rotateBudgetWindow({ tenantId: 't1', budgetId: 'b', actor: 'a' })
    )
    expect(refusal(error).code).toBe('AI_TOKENS_FEATURE_DISABLED')
  })
})

describe('budget actions: a throwing audit sink and another tenant', () => {
  /** The write stands and the call answers as it would with a working sink; the event was still offered once. */
  it('keeps the write and answers normally when the audit sink throws, on save, rotation and removal', async () => {
    const { actions, audits, rejected, store } = await boot({}, { throwing: true })
    const saved = await actions.upsertBudget(save({ id: 'b-1', window: 'day' }))
    expect(saved).toMatchObject({ id: 'b-1' })
    const rotated = await actions.rotateBudgetWindow({
      tenantId: 't1',
      budgetId: 'b-1',
      newWindowStart: new Date(Math.floor((Date.now() - 3_600_000) / 1000) * 1000),
      actor: 'op-1'
    })
    expect(rotated).toMatchObject({ id: 'b-1' })
    expect(await store.findBudgetById?.({ tenantId: 't1', id: 'b-1' })).toBeDefined()
    await expect(
      actions.removeBudget({ tenantId: 't1', budgetId: 'b-1', actor: 'op-1' })
    ).resolves.toEqual({ budgetId: 'b-1', removed: true })
    expect(await store.findBudgetById?.({ tenantId: 't1', id: 'b-1' })).toBeNull()
    expect(named(audits)).toEqual([
      'ai_tokens.budget.upserted',
      'ai_tokens.budget.rotated',
      'ai_tokens.budget.removed'
    ])
    expect(rejected).toEqual(['ai_tokens.audit', 'ai_tokens.audit', 'ai_tokens.audit'])
  })

  /** Another tenant's budget id is refused like an unknown one; its budget, its window and the audit log are untouched. */
  it('refuses a rotation of the budget of another tenant and changes nothing', async () => {
    const { actions, audits, store, writes } = await boot()
    await actions.upsertBudget(save({ id: 'b-1', tenantId: 't2', window: 'day' }))
    const before = await store.findBudgetById?.({ tenantId: 't2', id: 'b-1' })
    if (before === undefined || before === null) throw new Error('the budget of t2 was not saved')
    const windowStart = before.anchorAt ?? new Date()
    await store.adjustWindow?.(before.id, windowStart, { nanoUsd: 100n, tokens: 3, count: 1 })
    const windowBefore = await store.getWindow?.(before.id, windowStart)
    expect(windowBefore).toEqual({ spentNanoUsd: 100n, spentTokens: 3, spentCount: 1 })
    audits.length = 0
    writes.length = 0
    const error = await refused(
      actions.rotateBudgetWindow({
        tenantId: 't1',
        budgetId: 'b-1',
        newWindowStart: new Date(Date.now() - 3_600_000),
        actor: 'op-1'
      })
    )
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'budgetId' })
    expect([writes, audits]).toEqual([[], []])
    expect(await store.findBudgetById?.({ tenantId: 't2', id: 'b-1' })).toEqual(before)
    expect(await store.getWindow?.(before.id, windowStart)).toEqual(windowBefore)
  })
})

describe('budget actions: which argument a refusal of the id names', () => {
  /** The refusal a store gives for an id another tenant holds, marked as the PostgreSQL store marks it. */
  function foreignId(): Promise<never> {
    return Promise.reject(
      markCallerRefusal(
        new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, {
          reason: 'budget id is not available'
        }),
        'id'
      )
    )
  }

  it('names budgetId when a rotation finds its id taken between the read and the write', async () => {
    const { actions, later, audits } = await boot()
    await actions.upsertBudget(save({ id: 'b-1' }))
    audits.length = 0
    later.upsert = foreignId
    const error = await refused(
      actions.rotateBudgetWindow({ tenantId: 't1', budgetId: 'b-1', actor: 'op-1' })
    )
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'budgetId' })
    expect(audits).toEqual([])
  })

  it('passes on a store failure that is no caller refusal when a rotation writes', async () => {
    const { actions, later } = await boot()
    await actions.upsertBudget(save({ id: 'b-1' }))
    later.upsert = (): Promise<never> => Promise.reject(new Error('store down'))
    await expect(
      actions.rotateBudgetWindow({ tenantId: 't1', budgetId: 'b-1', actor: 'op-1' })
    ).rejects.toThrow('store down')
  })

  it("names id when the store answers another tenant's row for the id before the save", async () => {
    const { actions, store, later, writes } = await boot()
    await actions.upsertBudget(save({ id: 'b-1' }))
    const row = await store.findBudgetById?.({ tenantId: 't1', id: 'b-1' })
    later.findBudgetById = (): Promise<unknown> => Promise.resolve({ ...row, tenantId: 't2' })
    writes.length = 0
    const error = await refused(actions.upsertBudget(save({ id: 'b-1' })))
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'id' })
    expect(writes).toEqual([])
  })

  it('names id when a save gave an id and the store refused it as foreign', async () => {
    const { actions, later } = await boot()
    later.upsert = foreignId
    const error = await refused(actions.upsertBudget(save({ id: 'b-1' })))
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'id' })
  })

  it('leaves a store that answers another tenant, for a save with no id, a configuration error', async () => {
    const { actions, store, later, audits } = await boot()
    await actions.upsertBudget(save({ id: 'b-2', tenantId: 't2' }))
    const other = await store.findBudgetById?.({ tenantId: 't2', id: 'b-2' })
    audits.length = 0
    later.upsert = (): Promise<unknown> => Promise.resolve(other)
    const error = await refused(actions.upsertBudget(save()))
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_CONFIG', argument: undefined })
    expect((error as AiTokensException).getStatus()).toBe(500)
    expect(audits).toEqual([])
  })

  it('names id when a save gave an id and the store answered another tenant', async () => {
    const { actions, store, later } = await boot()
    await actions.upsertBudget(save({ id: 'b-3', tenantId: 't2' }))
    const other = await store.findBudgetById?.({ tenantId: 't2', id: 'b-3' })
    later.findBudgetById = (): Promise<null> => Promise.resolve(null)
    later.upsert = (): Promise<unknown> => Promise.resolve(other)
    const error = await refused(actions.upsertBudget(save({ id: 'b-3' })))
    expect(refusal(error)).toEqual({ code: 'AI_TOKENS_INVALID_QUERY', argument: 'id' })
  })

  it('answers a direct call of the budget service with the canonical configuration refusal, with the mark in neither its body nor its JSON', async () => {
    const { actions } = await boot()
    const context = Reflect.get(actions, 'budget') as {
      budgets: { upsertBudget(input: object): Promise<unknown> }
    }
    const error = (await refused(
      context.budgets.upsertBudget({
        tenantId: 't1',
        scope: { type: 'user', id: 'u1' },
        window: 'day'
      })
    )) as AiTokensException
    expect(JSON.parse(JSON.stringify(error.getResponse()))).toEqual({
      error: {
        code: 'AI_TOKENS_INVALID_CONFIG',
        message:
          'The AI tokens module configuration is invalid; check markup, limits, currency/fx, and store port methods.',
        details: { reason: 'a budget must define at least one limit dimension' }
      }
    })
    expect(error.getStatus()).toBe(500)
    expect(JSON.stringify(error)).not.toMatch(/limit"|caller|argument/)
  })
})
