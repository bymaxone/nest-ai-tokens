/**
 * @fileoverview The pruning of the budget-reference sweep against in-memory stores, when a store cannot spare one tenant or a marker
 * older than the retention remains: the given-back applications are kept while a marker is old, the pruning is paused for every
 * tenant on a store that cannot spare one, and a failed read or deletion is counted with the rest of the tick.
 * @layer server
 */

import { Logger } from '@nestjs/common'
import { usageRecord } from '../../../test/fakes/budget-fixtures'
import {
  ALL_LINE,
  DELTA,
  GRACE,
  OCCURRED,
  RETENTION,
  SETTLE_LINE,
  TTL,
  WINDOW,
  committed,
  references,
  rig,
  warned
} from '../../../test/fakes/budget-reference-sweeper-fixtures'
import type { InMemoryBudgetStore } from '../../../test/fakes/in-memory-budget-store'
import { LedgerService } from '../services/ledger.service'
import { BudgetReferenceSweeper } from './budget-reference-sweeper'
import { setRealmGuard } from '../utils/prototype-guard'

// These rows plant keys on Object.prototype to prove what the library reads beneath the realm guard, which would refuse them; the guard is proven in prototype-guard.spec.ts.
beforeAll(() => {
  setRealmGuard(false)
})
afterAll(() => {
  setRealmGuard(true)
})

describe('BudgetReferenceSweeper', () => {
  beforeEach(() => void jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined))
  afterEach(() => void jest.restoreAllMocks())

  /**
   * Pruning deletes the record that made a movement replayable, once the movement belongs to a row that ended and the
   * application is older than the retention. It moves no window.
   */
  describe('pruning', () => {
    /** A store that cannot spare a tenant is paused for all, and says so with the line that names no tenant count. */
    it('pauses the given-back pruning for every tenant on a store that cannot spare one', async () => {
      const r = await rig()
      await r.budgets.upsert({
        id: 'b2',
        tenantId: 't2',
        scope: { type: 'user', id: 'u1' },
        window: 'month',
        softThresholds: [],
        policy: 'block'
      })
      await r.budgets.consumeWindowOnce(
        { key: 'reserve:x', budgetId: 'b2', attempt: 'row' },
        WINDOW,
        DELTA,
        {}
      )
      await r.budgets.dropReference({ key: 'reserve:x', budgetId: 'b2', attempt: 'row' })
      await r.ledgerStore.append(
        usageRecord({
          tenantId: 't1',
          scope: { type: 'user', id: 'u1' },
          status: 'released',
          idempotencyKey: 'rel',
          occurredAt: OCCURRED
        }),
        'hash',
        undefined,
        { reason: 'refund' }
      )
      const bare = Object.create(r.budgets, {
        pruneGivenBackExcept: { value: undefined }
      }) as InMemoryBudgetStore
      const sweeper = new BudgetReferenceSweeper(
        bare,
        new LedgerService(r.ledgerStore),
        { graceSeconds: GRACE, holdTtlSeconds: TTL, retentionSeconds: RETENTION },
        r.now
      )
      r.advance(RETENTION + 1)
      await sweeper.sweep()
      expect(warned()).toEqual([ALL_LINE])
      expect(
        await r.budgets.dropReference({ key: 'reserve:x', budgetId: 'b2', attempt: 'row' })
      ).toBe('missing')
    })

    /** A listing that may have been cut at the page size cannot name every tenant, so nobody is pruned. */
    it('pauses the given-back pruning for every tenant when the marker listing may be truncated', async () => {
      const r = await rig({ pageSize: 1 })
      await r.budgets.upsert({
        id: 'b2',
        tenantId: 't2',
        scope: { type: 'user', id: 'u1' },
        window: 'month',
        softThresholds: [],
        policy: 'block'
      })
      await r.budgets.consumeWindowOnce(
        { key: 'reserve:x', budgetId: 'b2', attempt: 'row' },
        WINDOW,
        DELTA,
        {}
      )
      await r.budgets.dropReference({ key: 'reserve:x', budgetId: 'b2', attempt: 'row' })
      for (const [tenantId, key] of [
        ['t1', 'a'],
        ['t3', 'b']
      ] as const) {
        await r.ledgerStore.append(
          usageRecord({
            tenantId,
            scope: { type: 'user', id: 'u1' },
            status: 'released',
            idempotencyKey: key,
            occurredAt: OCCURRED
          }),
          `hash-${key}`,
          undefined,
          { reason: 'refund' }
        )
      }
      r.advance(RETENTION + 1)
      await r.sweeper.sweep()
      expect(warned()).toEqual([ALL_LINE])
      expect(
        await r.budgets.dropReference({ key: 'reserve:x', budgetId: 'b2', attempt: 'row' })
      ).toBe('missing')
    })

    /** With no marker older than the retention the pruning spares nobody. */
    it('prunes every tenant when no marker is older than the retention', async () => {
      const r = await rig()
      await r.budgets.upsert({
        id: 'b2',
        tenantId: 't2',
        scope: { type: 'user', id: 'u1' },
        window: 'month',
        softThresholds: [],
        policy: 'block'
      })
      for (const budgetId of ['b1', 'b2']) {
        await r.budgets.consumeWindowOnce(
          { key: 'record:g', budgetId, attempt: 'a' },
          WINDOW,
          DELTA,
          {}
        )
        await r.budgets.dropReference({ key: 'record:g', budgetId, attempt: 'a' })
      }
      r.advance(RETENTION + 1)
      await r.sweeper.sweep()
      for (const budgetId of ['b1', 'b2'])
        expect(await r.budgets.dropReference({ key: 'record:g', budgetId, attempt: 'a' })).toBe(
          'absent'
        )
      expect(Reflect.get(Logger.prototype, 'warn')).not.toHaveBeenCalled()
    })

    it('counts a failed read of the markers with the rest of the tick and prunes nothing given back', async () => {
      const r = await rig()
      await r.budgets.consumeWindowOnce(
        { key: 'record:g', budgetId: 'b1', attempt: 'a' },
        WINDOW,
        DELTA,
        {}
      )
      await r.budgets.dropReference({ key: 'record:g', budgetId: 'b1', attempt: 'a' })
      jest.spyOn(r.ledgerStore, 'findEffectsOwed').mockRejectedValue(new Error('down'))
      const pruned = jest.spyOn(r.budgets, 'pruneGivenBack')
      r.advance(RETENTION + 1)
      await r.sweeper.sweep()
      expect(pruned).not.toHaveBeenCalled()
      expect(warned()).toEqual([SETTLE_LINE(1)])
    })

    /** A committed reference with no row under its key, or under a key the table does not know, is left alone. */
    it('keeps a reference whose row is missing and one whose key it does not know', async () => {
      const r = await rig()
      for (const key of ['record:none', 'other:x']) {
        const reference = { key, budgetId: 'b1', attempt: 'a' }
        await r.budgets.consumeWindowOnce(reference, WINDOW, DELTA, {})
        await r.budgets.commitReference(reference)
      }
      r.advance(RETENTION + 1)
      await r.sweeper.sweep()
      expect(await references(r.budgets)).toEqual(['other:x/row', 'record:none/row'])
    })

    /** The applications of a capture, a reversal and a release are judged by the row they settle: its id, or the hold's key. */
    it.each([
      ['capture:', 'posted', true],
      ['capture:', 'pending', false],
      ['reverse:', 'reversed', true],
      ['reverse:', 'posted', false],
      ['release:reserve:', 'released', true],
      ['release:reserve:', 'posted', false]
    ] as const)(
      'prunes a %s application when its row is %s: %s',
      async (prefix, status, pruned) => {
        const r = await rig()
        const row = await r.ledgerStore.append(
          usageRecord({
            tenantId: 't1',
            scope: { type: 'user', id: 'u1' },
            status,
            idempotencyKey: 'hold-9',
            occurredAt: OCCURRED
          }),
          'hash'
        )
        const key = prefix === 'release:reserve:' ? `${prefix}hold-9` : `${prefix}${row.id}`
        const reference = { key, budgetId: 'b1', attempt: 'a' }
        await r.budgets.adjustWindowOnce(reference, WINDOW, DELTA)
        await r.budgets.commitReference(reference)
        r.advance(RETENTION + 1)
        await r.sweeper.sweep()
        expect(await references(r.budgets)).toEqual(pruned ? [] : [`${key}/row`])
      }
    )

    it('does not delete the application of a capture whose row belongs to another tenant', async () => {
      const r = await rig()
      const row = await r.ledgerStore.append(
        usageRecord({
          tenantId: 't2',
          status: 'posted',
          idempotencyKey: 'x',
          occurredAt: OCCURRED
        }),
        'hash'
      )
      const reference = { key: `capture:${row.id}`, budgetId: 'b1', attempt: 'a' }
      await r.budgets.adjustWindowOnce(reference, WINDOW, DELTA)
      await r.budgets.commitReference(reference)
      r.advance(RETENTION + 1)
      await r.sweeper.sweep()
      expect(await references(r.budgets)).toEqual([`${reference.key}/row`])
    })

    /** An application that was given back is deleted once it is older than the retention; a younger one stays. */
    it('deletes the applications given back before the retention, and not the ones given back since', async () => {
      const r = await rig()
      const give = async (key: string): Promise<void> => {
        await r.budgets.consumeWindowOnce({ key, budgetId: 'b1', attempt: 'a' }, WINDOW, DELTA, {})
        await r.budgets.dropReference({ key, budgetId: 'b1', attempt: 'a' })
      }
      await give('record:old')
      r.advance(RETENTION + 1)
      await give('record:new')
      await r.sweeper.sweep()
      // Dropping a reference tells an application that is gone ('absent') from one that is given back and still recorded
      // ('missing'); taking the key again would answer 'applied' either way.
      expect(
        await r.budgets.dropReference({ key: 'record:old', budgetId: 'b1', attempt: 'a' })
      ).toBe('absent')
      expect(
        await r.budgets.dropReference({ key: 'record:new', budgetId: 'b1', attempt: 'a' })
      ).toBe('missing')
    })

    it('counts a failed deletion of given-back applications with the rest of the tick', async () => {
      const r = await rig()
      jest.spyOn(r.budgets, 'pruneGivenBackExcept').mockRejectedValue(new Error('down'))
      await r.sweeper.sweep()
      expect(warned()).toEqual([SETTLE_LINE(1)])
    })

    /** A store that only knows the pruning of every tenant is still pruned by it when nothing owes effects. */
    it('prunes with the store that cannot spare a tenant when no marker is older than the retention', async () => {
      const r = await rig()
      await r.budgets.consumeWindowOnce(
        { key: 'record:g', budgetId: 'b1', attempt: 'a' },
        WINDOW,
        DELTA,
        {}
      )
      await r.budgets.dropReference({ key: 'record:g', budgetId: 'b1', attempt: 'a' })
      const bare = Object.create(r.budgets, {
        pruneGivenBackExcept: { value: undefined }
      }) as InMemoryBudgetStore
      const sweeper = new BudgetReferenceSweeper(
        bare,
        new LedgerService(r.ledgerStore),
        { graceSeconds: GRACE, holdTtlSeconds: TTL, retentionSeconds: RETENTION },
        r.now
      )
      r.advance(RETENTION + 1)
      await sweeper.sweep()
      expect(await r.budgets.dropReference({ key: 'record:g', budgetId: 'b1', attempt: 'a' })).toBe(
        'absent'
      )
      expect(Reflect.get(Logger.prototype, 'warn')).not.toHaveBeenCalled()
    })

    it('leaves the pruning to a store that can do it, and logs a failure once per tick', async () => {
      const r = await rig()
      await committed(r, 'record:f1', 'posted')
      await committed(r, 'record:f2', 'posted')
      jest.spyOn(r.budgets, 'pruneApplication').mockRejectedValue(new Error('down'))
      r.advance(RETENTION + 1)
      await r.sweeper.sweep()
      expect(warned()).toEqual([SETTLE_LINE(2)])
    })

    /** The pruning of a store that spares tenants and has no other is asked for with no tenant spared when nothing is owed: an empty list, nothing else. */
    it('asks a store with no pruning of every tenant to prune with an empty list of spared tenants', async () => {
      const r = await rig()
      const only = Object.create(r.budgets, {
        pruneGivenBack: { value: undefined }
      }) as InMemoryBudgetStore
      const spy = jest.spyOn(only, 'pruneGivenBackExcept')
      const sweeper = new BudgetReferenceSweeper(
        only,
        new LedgerService(r.ledgerStore),
        { graceSeconds: GRACE, holdTtlSeconds: TTL, retentionSeconds: RETENTION },
        r.now
      )
      r.advance(RETENTION + 1)
      await sweeper.sweep()
      expect(spy).toHaveBeenCalledWith(expect.any(Date), expect.any(Number), [])
    })

    /** The listing was longer than a page, and by the time the single check ran the markers had cleared: nothing is owed, so no tenant is spared. */
    it('prunes with an empty list of spared tenants when the markers clear between the listing and the check', async () => {
      const r = await rig({ pageSize: 1 })
      const only = Object.create(r.budgets, {
        pruneGivenBack: { value: undefined }
      }) as InMemoryBudgetStore
      const spy = jest.spyOn(only, 'pruneGivenBackExcept')
      const ledger = new LedgerService(r.ledgerStore)
      const owed = {
        record: usageRecord({ tenantId: 't1', idempotencyKey: 'x1' }),
        marker: { settlement: 'capture' }
      } as unknown as Awaited<ReturnType<LedgerService['findEffectsOwed']>>[number]
      jest
        .spyOn(ledger, 'findEffectsOwed')
        .mockResolvedValueOnce([owed, owed])
        .mockResolvedValue([])
      const sweeper = new BudgetReferenceSweeper(
        only,
        ledger,
        { graceSeconds: GRACE, holdTtlSeconds: TTL, retentionSeconds: RETENTION },
        r.now,
        { pageSize: 1 }
      )
      r.advance(RETENTION + 1)
      await sweeper.sweep()
      expect(spy).toHaveBeenCalledWith(expect.any(Date), 1, [])
      expect(Reflect.get(Logger.prototype, 'warn')).not.toHaveBeenCalled()
    })

    /** A store that knows no pruning of given-back applications says nothing about a marker that is owed: there is nothing to pause. */
    it('logs no pause for a store with no pruning at all, whatever is owed', async () => {
      const r = await rig({ pageSize: 1 })
      for (const key of ['x1', 'x2'])
        await r.ledgerStore.append(
          usageRecord({
            tenantId: 't1',
            scope: { type: 'user', id: 'u1' },
            status: 'released',
            idempotencyKey: key,
            occurredAt: OCCURRED
          }),
          `hash-${key}`,
          undefined,
          { reason: 'refund' }
        )
      const none = Object.create(r.budgets, {
        pruneGivenBack: { value: undefined },
        pruneGivenBackExcept: { value: undefined }
      }) as InMemoryBudgetStore
      const sweeper = new BudgetReferenceSweeper(
        none,
        new LedgerService(r.ledgerStore),
        { graceSeconds: GRACE, holdTtlSeconds: TTL, retentionSeconds: RETENTION },
        r.now,
        { pageSize: 1 }
      )
      r.advance(RETENTION + 1)
      await sweeper.sweep()
      expect(Reflect.get(Logger.prototype, 'warn')).not.toHaveBeenCalled()
    })

    /** The same store keeps the pause when a marker is owed and the listing cannot name the tenants, and prunes nothing. */
    it('pauses for every tenant on a store with no pruning of every tenant when the marker listing may be truncated', async () => {
      const r = await rig({ pageSize: 1 })
      await r.budgets.consumeWindowOnce(
        { key: 'record:g', budgetId: 'b1', attempt: 'a' },
        WINDOW,
        DELTA,
        {}
      )
      await r.budgets.dropReference({ key: 'record:g', budgetId: 'b1', attempt: 'a' })
      for (const key of ['x1', 'x2'])
        await r.ledgerStore.append(
          usageRecord({
            tenantId: 't1',
            scope: { type: 'user', id: 'u1' },
            status: 'released',
            idempotencyKey: key,
            occurredAt: OCCURRED
          }),
          `hash-${key}`,
          undefined,
          { reason: 'refund' }
        )
      const only = Object.create(r.budgets, {
        pruneGivenBack: { value: undefined }
      }) as InMemoryBudgetStore
      const sweeper = new BudgetReferenceSweeper(
        only,
        new LedgerService(r.ledgerStore),
        { graceSeconds: GRACE, holdTtlSeconds: TTL, retentionSeconds: RETENTION },
        r.now,
        { pageSize: 1 }
      )
      r.advance(RETENTION + 1)
      await sweeper.sweep()
      expect(await r.budgets.dropReference({ key: 'record:g', budgetId: 'b1', attempt: 'a' })).toBe(
        'missing'
      )
      expect(warned()).toEqual([ALL_LINE])
    })
  })
})
