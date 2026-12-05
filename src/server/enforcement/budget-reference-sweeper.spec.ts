/**
 * @fileoverview The budget-reference sweep against in-memory stores: for every cell of the verdict product, the sweep
 * leaves the window and the references a run in which the call never failed would have left. A reference an attempt left
 * behind is given back when its row is not the same call, renamed to `row` when it is, and a committed reference is
 * left alone, except the reservation of a released hold.
 * @layer server
 */

import { Logger } from '@nestjs/common'
import { usageRecord } from '../../../test/fakes/budget-fixtures'
import {
  DELTA,
  GRACE,
  OCCURRED,
  RETENTION,
  SETTLE_LINE,
  TTL,
  WINDOW,
  ZERO,
  references,
  rig,
  warned
} from '../../../test/fakes/budget-reference-sweeper-fixtures'
import type { Rig } from '../../../test/fakes/budget-reference-sweeper-fixtures'
import { InMemoryBudgetStore } from '../../../test/fakes/in-memory-budget-store'
import type { ReferenceKind, ReferenceName, RowState } from '../services/budget-reference-verdict'
import { LOG_EVENTS } from '../utils/log-events'
import { BudgetReferenceSweeper } from './budget-reference-sweeper'
import { LedgerService } from '../services/ledger.service'
import { setRealmGuard } from '../utils/prototype-guard'

// These rows plant keys on Object.prototype to prove what the library reads beneath the realm guard, which would refuse them; the guard is proven in prototype-guard.spec.ts.
beforeAll(() => {
  setRealmGuard(false)
})
afterAll(() => {
  setRealmGuard(true)
})

/** Put one cell of the product in place: the application and its reference, and the ledger row under the key. */
async function arrange(
  r: Rig,
  kind: ReferenceKind,
  name: ReferenceName,
  state: RowState,
  same: boolean
): Promise<string> {
  const key = `${kind}:k1`
  const reference = { key, budgetId: 'b1', attempt: 'a1' }
  expect(await r.budgets.consumeWindowOnce(reference, WINDOW, DELTA, {})).toBe('applied')
  if (name === 'row') await r.budgets.commitReference(reference)
  if (state !== 'none') {
    await r.ledgerStore.append(
      {
        ...usageRecord({
          tenantId: 't1',
          scope: { type: 'user', id: same ? 'u1' : 'u2' },
          billedCostNanoUsd: 25n,
          inputTokens: 100,
          totalTokens: 100,
          occurredAt: OCCURRED,
          status: state,
          idempotencyKey: `k1`
        })
      },
      'hash'
    )
  }
  return `${key}/${name === 'row' ? 'row' : 'a1'}`
}

describe('BudgetReferenceSweeper', () => {
  beforeEach(() => void jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined))
  afterEach(() => void jest.restoreAllMocks())

  /**
   * Invariant: whatever the cell, the sweep ends with the window and the references of a run in which nothing failed. A
   * movement given back leaves a zero window and no reference (the call never happened); a movement kept leaves the
   * window at the call's amount and exactly one reference, named `row`; a reference that is not judged stays as it was.
   */
  const CELLS: [
    ReferenceKind,
    ReferenceName,
    RowState,
    'same' | 'other',
    'drop' | 'commit' | 'keep'
  ][] = [
    ['reserve', 'attempt', 'none', 'other', 'drop'],
    ['reserve', 'attempt', 'pending', 'same', 'commit'],
    ['reserve', 'attempt', 'pending', 'other', 'drop'],
    ['reserve', 'attempt', 'posted', 'same', 'commit'],
    ['reserve', 'attempt', 'posted', 'other', 'drop'],
    ['reserve', 'attempt', 'reversed', 'same', 'commit'],
    ['reserve', 'attempt', 'reversed', 'other', 'drop'],
    ['reserve', 'attempt', 'released', 'same', 'drop'],
    ['record', 'attempt', 'none', 'other', 'drop'],
    ['record', 'attempt', 'pending', 'same', 'drop'],
    ['record', 'attempt', 'posted', 'same', 'commit'],
    ['record', 'attempt', 'posted', 'other', 'drop'],
    ['record', 'attempt', 'reversed', 'same', 'commit'],
    ['record', 'attempt', 'reversed', 'other', 'drop'],
    ['record', 'attempt', 'released', 'same', 'drop'],
    ['reserve', 'row', 'pending', 'same', 'keep'],
    ['reserve', 'row', 'posted', 'same', 'keep'],
    ['reserve', 'row', 'reversed', 'same', 'keep'],
    ['reserve', 'row', 'released', 'same', 'drop'],
    ['record', 'row', 'posted', 'same', 'keep'],
    ['record', 'row', 'reversed', 'same', 'keep']
  ]

  it.each(CELLS)(
    '%s reference named %s with a %s row that is %s: %s',
    async (kind, name, state, same, verdict) => {
      const r = await rig()
      const left = await arrange(r, kind, name, state, same === 'same')
      // A `row` reference of a hold is judged once it is older than the hold TTL plus the grace; an attempt's after the grace.
      r.advance(TTL + GRACE + 1)
      await r.sweeper.sweep()
      const window = (await r.budgets.getWindow('b1', WINDOW)) ?? ZERO
      if (verdict === 'drop') {
        expect(window).toEqual(ZERO)
        expect(await references(r.budgets)).toEqual([])
      } else if (verdict === 'commit') {
        expect(window).toEqual({ spentNanoUsd: 25n, spentTokens: 100, spentCount: 1 })
        expect(await references(r.budgets)).toEqual([`${kind}:k1/row`])
      } else {
        expect(window).toEqual({ spentNanoUsd: 25n, spentTokens: 100, spentCount: 1 })
        expect(await references(r.budgets)).toEqual([left])
      }
    }
  )

  /** The budget a reference names is read as the store returned it: a `features` planted on `Object.prototype` does not make the call another call. */
  it('commits the reference of the same call when a features is planted on Object.prototype and the budget has none', async () => {
    const r = await rig()
    await arrange(r, 'reserve', 'attempt', 'posted', true)
    r.advance(TTL + GRACE + 1)
    Object.defineProperty(Object.prototype, 'features', {
      value: ['planted.feature'],
      configurable: true,
      writable: true,
      enumerable: false
    })
    try {
      await r.sweeper.sweep()
    } finally {
      Reflect.deleteProperty(Object.prototype, 'features')
    }
    expect(await r.budgets.getWindow('b1', WINDOW)).toEqual({
      spentNanoUsd: 25n,
      spentTokens: 100,
      spentCount: 1
    })
    expect(await references(r.budgets)).toEqual(['reserve:k1/row'])
  })

  /** A budget the store no longer has is nobody's: the reference is judged as another call's and given back. */
  it('gives back the reference of an attempt whose budget no longer exists', async () => {
    const r = await rig()
    await arrange(r, 'reserve', 'attempt', 'posted', true)
    jest.spyOn(r.budgets, 'findBudgetById').mockResolvedValue(null)
    r.advance(TTL + GRACE + 1)
    await r.sweeper.sweep()
    expect(await references(r.budgets)).toEqual([])
  })

  /** A reference that is not older than the grace belongs to an attempt that may still be running: it is not touched. */
  it('leaves a reference younger than the grace alone', async () => {
    const r = await rig()
    await arrange(r, 'record', 'attempt', 'none', false)
    r.advance(GRACE - 1)
    await r.sweeper.sweep()
    expect(await references(r.budgets)).toEqual(['record:k1/a1'])
    expect((await r.budgets.getWindow('b1', WINDOW))?.spentNanoUsd).toBe(25n)
  })

  /** The reservation of a released hold is judged only once it is older than the hold TTL plus the grace. */
  it('leaves the committed reservation of a released hold alone until it is older than the TTL plus the grace', async () => {
    const r = await rig()
    await arrange(r, 'reserve', 'row', 'released', true)
    r.advance(TTL + GRACE - 1)
    await r.sweeper.sweep()
    expect(await references(r.budgets)).toEqual(['reserve:k1/row'])
    r.advance(2)
    await r.sweeper.sweep()
    expect(await references(r.budgets)).toEqual([])
    expect(await r.budgets.getWindow('b1', WINDOW)).toEqual(ZERO)
  })

  /** A second sweep, and a sweep that finds nothing, change nothing. */
  it('is idempotent', async () => {
    const r = await rig()
    await arrange(r, 'record', 'attempt', 'posted', true)
    r.advance(GRACE + 1)
    await r.sweeper.sweep()
    const once = [await references(r.budgets), await r.budgets.getWindow('b1', WINDOW)]
    await r.sweeper.sweep()
    expect([await references(r.budgets), await r.budgets.getWindow('b1', WINDOW)]).toEqual(once)
    expect(Reflect.get(Logger.prototype, 'warn')).not.toHaveBeenCalled()
  })

  /**
   * Invariant: the kept `row` references of live calls, which stay older than the bound for as long as their rows stand,
   * never starve a reference that needs a verdict. With a page of two and one page a tick, the cursor walks past four kept
   * reservations and reaches the released one behind them on the third tick, and wraps to the start after the last page.
   */
  it('reaches a reference behind more kept references than a page holds, over several ticks, and wraps', async () => {
    const r = await rig({ pageSize: 2, pages: 1 })
    for (const [index, state] of (
      ['posted', 'posted', 'posted', 'posted', 'released'] as const
    ).entries()) {
      const key = `reserve:h${String(index)}`
      const reference = { key, budgetId: 'b1', attempt: 'a' }
      await r.budgets.consumeWindowOnce(reference, WINDOW, DELTA, {})
      await r.budgets.commitReference(reference)
      await r.ledgerStore.append(
        {
          ...usageRecord({
            tenantId: 't1',
            scope: { type: 'user', id: 'u1' },
            status: state,
            idempotencyKey: `h${String(index)}`,
            occurredAt: OCCURRED
          })
        },
        'hash'
      )
      r.advance(1)
    }
    r.advance(TTL + GRACE)
    await r.sweeper.sweep()
    await r.sweeper.sweep()
    expect(await references(r.budgets)).toHaveLength(5)
    await r.sweeper.sweep()
    expect(await references(r.budgets)).toEqual([
      'reserve:h0/row',
      'reserve:h1/row',
      'reserve:h2/row',
      'reserve:h3/row'
    ])
    expect((await r.budgets.getWindow('b1', WINDOW))?.spentNanoUsd).toBe(100n)
    // The walk ended on a short page and wrapped: the next tick starts again from the first reference, and changes nothing.
    await r.sweeper.sweep()
    await r.sweeper.sweep()
    expect(await references(r.budgets)).toHaveLength(4)
  })

  /**
   * Invariant: a tenant-wide budget cannot tell two payers apart and need not. Both attempts hold the one application, whose
   * movement is counted once; whichever reference the sweep renames first becomes `row` and the other drops itself.
   */
  it('counts a tenant-wide movement once when two payers each hold a reference on it', async () => {
    const r = await rig()
    await r.budgets.upsert({
      id: 'b1',
      tenantId: 't1',
      scope: { type: 'tenant', id: 't1' },
      window: 'month',
      softThresholds: [],
      policy: 'block'
    })
    await r.budgets.consumeWindowOnce(
      { key: 'record:k1', budgetId: 'b1', attempt: 'a1' },
      WINDOW,
      DELTA,
      {}
    )
    await r.budgets.consumeWindowOnce(
      { key: 'record:k1', budgetId: 'b1', attempt: 'a2' },
      WINDOW,
      DELTA,
      {}
    )
    await r.ledgerStore.append(
      {
        ...usageRecord({
          tenantId: 't1',
          scope: { type: 'user', id: 'u1' },
          billedCostNanoUsd: 25n,
          inputTokens: 100,
          totalTokens: 100,
          occurredAt: OCCURRED,
          idempotencyKey: 'k1'
        })
      },
      'hash'
    )
    r.advance(GRACE + 1)
    await r.sweeper.sweep()
    expect(await references(r.budgets)).toEqual(['record:k1/row'])
    expect(await r.budgets.getWindow('b1', WINDOW)).toEqual({
      spentNanoUsd: 25n,
      spentTokens: 100,
      spentCount: 1
    })
  })

  /** A `record:` reference whose application moved another amount than the row's billed amount is another call's: given back. */
  it("drops a record reference whose application delta differs from the row's amount", async () => {
    const r = await rig()
    await r.budgets.consumeWindowOnce(
      { key: 'record:k1', budgetId: 'b1', attempt: 'a1' },
      WINDOW,
      { nanoUsd: 30n, tokens: 100, count: 1 },
      {}
    )
    await r.ledgerStore.append(
      {
        ...usageRecord({
          tenantId: 't1',
          scope: { type: 'user', id: 'u1' },
          billedCostNanoUsd: 25n,
          inputTokens: 100,
          totalTokens: 100,
          occurredAt: OCCURRED,
          idempotencyKey: 'k1'
        })
      },
      'hash'
    )
    r.advance(GRACE + 1)
    await r.sweeper.sweep()
    expect(await references(r.budgets)).toEqual([])
    expect(await r.budgets.getWindow('b1', WINDOW)).toEqual(ZERO)
  })

  /** One reference that fails to settle never stops the rest, and the tick writes one summary line with a count, no amount. */
  it('settles the other references when one fails, and logs one line with a count', async () => {
    const r = await rig()
    for (const key of ['record:a', 'record:b'])
      await r.budgets.consumeWindowOnce({ key, budgetId: 'b1', attempt: 'x' }, WINDOW, DELTA, {})
    const original = r.budgets.dropReference.bind(r.budgets)
    jest
      .spyOn(r.budgets, 'dropReference')
      .mockImplementation((reference) =>
        reference.key === 'record:a' ? Promise.reject(new Error('down')) : original(reference)
      )
    r.advance(GRACE + 1)
    await r.sweeper.sweep()
    expect(await references(r.budgets)).toEqual(['record:a/x'])
    const lines = warned()
    expect(lines).toEqual([SETTLE_LINE(1)])
  })

  /** A listing that fails with something that is not an Error is still logged, as a fixed marker. */
  it('logs a rejection that is not an Error without its content', async () => {
    const r = await rig()
    jest.spyOn(r.budgets, 'findStaleReferences').mockRejectedValue('secret connection string')
    await r.sweeper.sweep()
    expect(warned()[0]).toEqual({
      event: LOG_EVENTS.budgetSweepScanFailed.event,
      message:
        'ai_tokens.budget_reference_sweep.scan_failed the listing of stale references failed',
      error: 'non-Error rejection'
    })
    expect(JSON.stringify(warned())).not.toContain('secret connection string')
  })

  /** An attempt-named reference whose key is no hold's or record's is not judged by this table. */
  it('leaves an attempt-named reference of a key it does not know alone', async () => {
    const r = await rig()
    await r.budgets.adjustWindowOnce(
      { key: 'capture:x', budgetId: 'b1', attempt: 'a' },
      WINDOW,
      DELTA
    )
    r.advance(GRACE + 1)
    await r.sweeper.sweep()
    expect(await references(r.budgets)).toEqual(['capture:x/a'])
  })

  /** A store that can list but not delete leaves the pruning out and still settles the references. */
  it('settles references for a store that cannot prune', async () => {
    const r = await rig()
    await arrange(r, 'record', 'attempt', 'none', false)
    const bare = Object.create(r.budgets, {
      pruneGivenBack: { value: undefined },
      pruneGivenBackExcept: { value: undefined },
      pruneApplication: { value: undefined }
    }) as InMemoryBudgetStore
    const sweeper = new BudgetReferenceSweeper(
      bare,
      new LedgerService(r.ledgerStore),
      { graceSeconds: GRACE, holdTtlSeconds: TTL, retentionSeconds: RETENTION },
      () => new Date(Date.now() + 10 * 365 * 86_400_000)
    )
    const listed = jest.spyOn(bare, 'findStaleReferences')
    await sweeper.sweep()
    expect(await references(r.budgets)).toEqual([])
    expect(listed.mock.calls.map(([query]) => query.selection)).not.toContain('retained')
  })

  /** One budget is loaded once for every reference of a page that names it. */
  it('loads a budget once for the references of a page that name it', async () => {
    const r = await rig()
    for (const key of ['record:a', 'record:b', 'record:c'])
      await r.budgets.consumeWindowOnce({ key, budgetId: 'b1', attempt: 'x' }, WINDOW, DELTA, {})
    const loaded = jest.spyOn(r.budgets, 'findBudgetById')
    r.advance(GRACE + 1)
    await r.sweeper.sweep()
    expect(loaded).toHaveBeenCalledTimes(1)
  })

  /** A reference that is kept is neither renamed nor dropped: the store is not asked to touch it. */
  it('asks the store to change nothing for a reference it keeps', async () => {
    const r = await rig()
    await arrange(r, 'reserve', 'row', 'posted', true)
    const commit = jest.spyOn(r.budgets, 'commitReference')
    const drop = jest.spyOn(r.budgets, 'dropReference')
    r.advance(TTL + GRACE + 1)
    await r.sweeper.sweep()
    expect([commit.mock.calls.length, drop.mock.calls.length]).toEqual([0, 0])
  })

  /** Without a clock of its own the sweep reads the wall clock: a reference that was just taken is younger than the grace. */
  it('reads the wall clock when none is given', async () => {
    const r = await rig()
    const real = new InMemoryBudgetStore()
    await real.upsert({
      id: 'b1',
      tenantId: 't1',
      scope: { type: 'user', id: 'u1' },
      window: 'month',
      softThresholds: [],
      policy: 'block'
    })
    await real.consumeWindowOnce(
      { key: 'record:now', budgetId: 'b1', attempt: 'a' },
      WINDOW,
      DELTA,
      {}
    )
    await new BudgetReferenceSweeper(real, new LedgerService(r.ledgerStore), {
      graceSeconds: GRACE,
      holdTtlSeconds: TTL,
      retentionSeconds: RETENTION
    }).sweep()
    expect(real.heldReferences()).toEqual(['record:now/a'])
  })

  /** A failed listing ends the tick with a logged line and no throw; the next tick retries. */
  it('logs a failed listing and ends the tick', async () => {
    const r = await rig()
    jest.spyOn(r.budgets, 'findStaleReferences').mockRejectedValue(new Error('down'))
    await expect(r.sweeper.sweep()).resolves.toBeUndefined()
    expect(warned()[0]).toEqual({
      event: LOG_EVENTS.budgetSweepScanFailed.event,
      message:
        'ai_tokens.budget_reference_sweep.scan_failed the listing of stale references failed',
      error: 'name=Error'
    })
  })

  /** A store without the listing leaves the sweep inactive. */
  it('does nothing for a store that cannot list stale references', async () => {
    const r = await rig()
    const bare = Object.create(r.budgets, {
      findStaleReferences: { value: undefined }
    }) as InMemoryBudgetStore
    const sweeper = new BudgetReferenceSweeper(bare, new LedgerService(r.ledgerStore), {
      graceSeconds: GRACE,
      holdTtlSeconds: TTL,
      retentionSeconds: RETENTION
    })
    await expect(sweeper.sweep()).resolves.toBeUndefined()
  })
})
