/**
 * @fileoverview The manager of a budget through the admin actions: that a save names it and the view and the audit event show it, that
 * a call of another manager is refused as a 403 with no event and no write, and that a manager that is not a name is a caller error.
 * @layer test
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { boot, refusal, refused, save } from '../../../test/fakes/admin-budget-harness'

describe('budget actions: managedBy', () => {
  /** A save names the manager, the view shows it, and the audit event carries it. */
  it('stores the manager of a save and shows it in the view and the audit event', async () => {
    const { actions, audits } = await boot({}, { managed: true })
    const view = await actions.upsertBudget(save({ id: 'b-1', managedBy: 'platform' }))
    expect(view.managedBy).toBe('platform')
    expect((audits[0]?.data as { details: { managedBy?: string } }).details.managedBy).toBe(
      'platform'
    )
  })

  /** A view of a budget no manager holds has no `managedBy`. */
  it('leaves managedBy off the view of a budget with no manager', async () => {
    const { actions } = await boot({}, { managed: true })
    expect('managedBy' in (await actions.upsertBudget(save({ id: 'b-1' })))).toBe(false)
  })

  /** A removal, a rotation and a save by another manager are refused as a 403 and leave the budget, with no event. */
  it('refuses the three calls of another manager with AI_TOKENS_BUDGET_MANAGED and no event', async () => {
    const { actions, audits, store } = await boot({}, { managed: true })
    await actions.upsertBudget(save({ id: 'b-1', managedBy: 'platform' }))
    audits.length = 0
    const calls = [
      actions.upsertBudget(save({ id: 'b-1', managedBy: 'tenant' })),
      actions.removeBudget({ tenantId: 't1', budgetId: 'b-1', actor: 'op', managedBy: 'tenant' }),
      actions.rotateBudgetWindow({
        tenantId: 't1',
        budgetId: 'b-1',
        actor: 'op',
        managedBy: 'tenant'
      })
    ]
    for (const call of calls) {
      const error = (await refused(call)) as AiTokensException
      expect(error).toBeInstanceOf(AiTokensException)
      expect(error.getStatus()).toBe(403)
      expect(JSON.stringify(error.getResponse())).not.toContain('platform')
    }
    expect(audits).toEqual([])
    expect((await store.findBudgetById?.({ tenantId: 't1', id: 'b-1' }))?.managedBy).toBe(
      'platform'
    )
  })

  /** The manager of a removal and of a rotation is the one the budget has: the calls go through and the event names it. */
  it('removes and rotates for the manager of the budget and names it in the events', async () => {
    const { actions, audits } = await boot({}, { managed: true })
    await actions.upsertBudget(save({ id: 'b-1', managedBy: 'platform' }))
    audits.length = 0
    await actions.rotateBudgetWindow({
      tenantId: 't1',
      budgetId: 'b-1',
      actor: 'op',
      managedBy: 'platform'
    })
    await actions.removeBudget({
      tenantId: 't1',
      budgetId: 'b-1',
      actor: 'op',
      managedBy: 'platform'
    })
    expect(
      audits.map((audit) => (audit.data as { details: { managedBy?: string } }).details.managedBy)
    ).toEqual(['platform', 'platform'])
  })

  /** A manager that is not a string, or not a name, is a caller error naming `managedBy`, before any write. */
  it.each([7, '', 'bad name'])(
    'refuses the manager %p as an invalid query naming managedBy',
    async (bad) => {
      const { actions, writes } = await boot({}, { managed: true })
      await actions.upsertBudget(save({ id: 'b-1' }))
      writes.length = 0
      for (const call of [
        actions.upsertBudget(save({ id: 'b-1', managedBy: bad })),
        actions.removeBudget({ tenantId: 't1', budgetId: 'b-1', actor: 'op', managedBy: bad }),
        actions.rotateBudgetWindow({ tenantId: 't1', budgetId: 'b-1', actor: 'op', managedBy: bad })
      ]) {
        expect(refusal(await refused(call))).toMatchObject({ argument: 'managedBy' })
      }
      expect(writes).toEqual([])
    }
  )
})
