/**
 * @fileoverview The pruning of the budget-reference sweep against in-memory stores: the application that made a movement replayable
 * is deleted once its row ended and it is older than the retention, kept while a row still owes effects, and left to the verdict for
 * a released hold. It moves no window.
 * @layer server
 */

import { Logger } from '@nestjs/common'
import { usageRecord } from '../../../test/fakes/budget-fixtures'
import {
  DELTA,
  GRACE,
  OCCURRED,
  RETENTION,
  TENANT_LINE,
  TTL,
  WINDOW,
  ZERO,
  committed,
  references,
  rig,
  warned
} from '../../../test/fakes/budget-reference-sweeper-fixtures'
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
    it.each([
      ['posted', 'record:k1'],
      ['reversed', 'record:k2'],
      ['posted', 'reserve:k3']
    ] as const)(
      'deletes the application of a %s row under %s once it is older than the retention, and moves no window',
      async (status, key) => {
        const r = await rig()
        await committed(r, key, status)
        r.advance(RETENTION - 1)
        await r.sweeper.sweep()
        expect(await references(r.budgets)).toEqual([`${key}/row`])
        r.advance(2)
        await r.sweeper.sweep()
        expect(await references(r.budgets)).toEqual([])
        expect((await r.budgets.getWindow('b1', WINDOW))?.spentNanoUsd).toBe(25n)
      }
    )

    /**
     * Invariant: a released hold's reservation is given back by the verdict, never deleted by the pruning. The two ages are
     * independent (the held walk judges it after the hold TTL plus the grace and can lag behind a cursor), so deleting its
     * application first would leave the movement counted with nothing left to give it back.
     */
    it('leaves the reservation of a released hold to the verdict even when it is older than the retention', async () => {
      const r = await rig()
      const short = new BudgetReferenceSweeper(
        r.budgets,
        new LedgerService(r.ledgerStore),
        { graceSeconds: GRACE, holdTtlSeconds: TTL, retentionSeconds: TTL },
        r.now
      )
      await committed(r, 'reserve:rel', 'released')
      r.advance(TTL + 1)
      await short.sweep()
      expect(await references(r.budgets)).toEqual(['reserve:rel/row'])
      expect((await r.budgets.getWindow('b1', WINDOW))?.spentNanoUsd).toBe(25n)
      r.advance(GRACE)
      await r.sweeper.sweep()
      expect(await references(r.budgets)).toEqual([])
      expect(await r.budgets.getWindow('b1', WINDOW)).toEqual(ZERO)
    })

    /** A hold that is still pending is the only thing its reference stands on: it is never pruned, however old. */
    it('never deletes the application of a pending hold', async () => {
      const r = await rig()
      await committed(r, 'reserve:p1', 'pending')
      r.advance(RETENTION * 3)
      await r.sweeper.sweep()
      expect(await references(r.budgets)).toEqual(['reserve:p1/row'])
    })

    /** An application whose row still owes effects is what a re-run of those effects relies on: it stays until the marker is cleared. */
    it('keeps the application of a row that still owes effects, and deletes it once they were finished', async () => {
      const r = await rig()
      await committed(r, 'record:m1', 'posted', true)
      r.advance(RETENTION + 1)
      await r.sweeper.sweep()
      expect(await references(r.budgets)).toEqual(['record:m1/row'])
      const row = await r.ledgerStore.findByIdempotencyKey('t1', 'm1')
      await r.ledgerStore.clearEffectsOwed(row?.id ?? '')
      await r.sweeper.sweep()
      expect(await references(r.budgets)).toEqual([])
    })

    /**
     * Invariant: a reversal whose effects are still owed keeps the application that deduplicates its budget leg. The marker of a
     * reversal is on the compensating row, not on the original the key names, so the pruning reads both; deleting it would let the
     * sweep's retry subtract the reversal's amounts a second time and erase unrelated spend.
     */
    it('keeps the application of a reversal whose compensating row still owes effects, and deletes it once they were finished', async () => {
      const r = await rig()
      const original = await r.ledgerStore.append(
        usageRecord({
          tenantId: 't1',
          scope: { type: 'user', id: 'u1' },
          status: 'posted',
          idempotencyKey: 'rev-orig',
          occurredAt: OCCURRED
        }),
        'hash'
      )
      const compensating = await r.ledgerStore.append(
        usageRecord({
          tenantId: 't1',
          scope: { type: 'user', id: 'u1' },
          status: 'posted',
          idempotencyKey: `reverse:${original.id}`,
          reversesRecordId: original.id,
          occurredAt: OCCURRED
        }),
        'hash',
        undefined,
        { reason: 'refund' }
      )
      await r.ledgerStore.transition(original.id, 'posted', 'reversed', {
        reversedByRecordId: compensating.id
      })
      const reference = { key: `reverse:${original.id}`, budgetId: 'b1', attempt: 'a' }
      await r.budgets.adjustWindowOnce(reference, WINDOW, DELTA)
      await r.budgets.commitReference(reference)
      r.advance(RETENTION + 1)
      await r.sweeper.sweep()
      expect(await references(r.budgets)).toEqual([`reverse:${original.id}/row`])
      await r.ledgerStore.clearEffectsOwed(compensating.id)
      await r.sweeper.sweep()
      expect(await references(r.budgets)).toEqual([])
    })

    /**
     * Invariant: while a released hold still owes its effects, the record of its given-back reservation stays, so a retry of the
     * release finds the application and gives nothing back a second time. The given-back applications carry no key to the row, so
     * the pruning waits for every marker older than the retention to be cleared.
     */
    it('keeps the given-back applications while a marker older than the retention remains, and deletes them once it is cleared', async () => {
      const r = await rig()
      const held = { key: 'reserve:rel', budgetId: 'b1', attempt: 'row' }
      await r.budgets.consumeWindowOnce(held, WINDOW, DELTA, {})
      await r.budgets.dropReference(held)
      const row = await r.ledgerStore.append(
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
      r.advance(RETENTION + 1)
      await r.sweeper.sweep()
      // The tick says why nothing was pruned, once, so a stuck marker is visible.
      expect(warned()).toEqual([TENANT_LINE(1)])
      // The application is still there: dropping the reference again finds it, with no reference left on it.
      expect(await r.budgets.dropReference(held)).toBe('missing')
      ;(Logger.prototype.warn as jest.Mock).mockClear()
      await r.ledgerStore.clearEffectsOwed(row.id)
      await r.sweeper.sweep()
      expect(await r.budgets.dropReference(held)).toBe('absent')
      expect(Reflect.get(Logger.prototype, 'warn')).not.toHaveBeenCalled()
    })

    /**
     * Invariant: a marker older than the retention protects the given-back applications of its own tenant and no other: the
     * application belongs to a budget and a budget to one tenant, and the retry that needs it is of a row of that tenant.
     */
    it('keeps the given-back applications of the tenant that owes effects and prunes the other tenants', async () => {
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
          { key: 'reserve:rel', budgetId, attempt: 'row' },
          WINDOW,
          DELTA,
          {}
        )
        await r.budgets.dropReference({ key: 'reserve:rel', budgetId, attempt: 'row' })
      }
      const row = await r.ledgerStore.append(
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
      r.advance(RETENTION + 1)
      await r.sweeper.sweep()
      expect(warned()).toEqual([TENANT_LINE(1)])
      expect(
        await r.budgets.dropReference({ key: 'reserve:rel', budgetId: 'b1', attempt: 'row' })
      ).toBe('missing')
      expect(
        await r.budgets.dropReference({ key: 'reserve:rel', budgetId: 'b2', attempt: 'row' })
      ).toBe('absent')
      ;(Logger.prototype.warn as jest.Mock).mockClear()
      await r.ledgerStore.clearEffectsOwed(row.id)
      await r.sweeper.sweep()
      expect(
        await r.budgets.dropReference({ key: 'reserve:rel', budgetId: 'b1', attempt: 'row' })
      ).toBe('absent')
      expect(Reflect.get(Logger.prototype, 'warn')).not.toHaveBeenCalled()
    })

    /** Two tenants with an old marker are two in the line, and a tenant with several markers is one. */
    it('counts the tenants that owe effects, not the markers', async () => {
      const r = await rig()
      for (const [tenantId, key] of [
        ['t1', 'a'],
        ['t1', 'b'],
        ['t2', 'c']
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
      expect(warned()).toEqual([TENANT_LINE(2)])
    })

    /** A listing that is exactly one page long is whole: the sweep asks for one row more than a page to tell. */
    it('names the tenants when the marker listing is exactly one page long', async () => {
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
      await r.ledgerStore.append(
        usageRecord({
          tenantId: 't1',
          scope: { type: 'user', id: 'u1' },
          status: 'released',
          idempotencyKey: 'a',
          occurredAt: OCCURRED
        }),
        'hash-a',
        undefined,
        { reason: 'refund' }
      )
      r.advance(RETENTION + 1)
      await r.sweeper.sweep()
      expect(warned()).toEqual([TENANT_LINE(1)])
      expect(
        await r.budgets.dropReference({ key: 'reserve:x', budgetId: 'b2', attempt: 'row' })
      ).toBe('absent')
    })
  })
})
