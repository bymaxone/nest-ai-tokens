/**
 * @fileoverview E2E: the admin budget actions on real PostgreSQL. A save answers with the stored budget and the status of
 * its window (a window with no row is zero spend), a rotation re-anchors the budget and opens the window, a removal
 * answers whether it removed, and another tenant's id is an unknown id: nothing is written and no event is recorded.
 * @layer test
 */

import { Test } from '@nestjs/testing'
import { BymaxAiTokensModule } from '@bymax-one/nest-ai-tokens'
import type { AiTokensEvent } from '@bymax-one/nest-ai-tokens'
import type { AiTokensErrorResponse } from '@bymax-one/nest-ai-tokens/shared'
import type { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { BymaxAiTokensAdminModule } from '../../src/admin/admin.module'
import { AiTokensAdminActionsService } from '../../src/admin/actions/admin-actions.service'
import { startPostgres, type PostgresFixture } from './harness'

let pg: PostgresFixture
let actions: AiTokensAdminActionsService
let close: () => Promise<void>
const audits: AiTokensEvent[] = []
/** Set to make the next window reads fail. */
const broken = { getWindow: false }

beforeAll(async () => {
  pg = await startPostgres()
  const store = new Proxy(pg.store, {
    get(target, name, receiver): unknown {
      if (name === 'getWindow' && broken.getWindow) {
        return (): Promise<never> => Promise.reject(new Error('down'))
      }
      const member: unknown = Reflect.get(target, name, receiver)
      return typeof member === 'function' ? member.bind(target) : member
    }
  })
  const sink = {
    deliver: (event: AiTokensEvent): Promise<void> => {
      if (event.type === 'ai_tokens.audit') audits.push(event)
      return Promise.resolve()
    }
  }
  const moduleRef = await Test.createTestingModule({
    imports: [
      BymaxAiTokensModule.forRoot({
        store,
        budgets: {},
        events: { sink },
        scopeResolver: (): never => {
          throw new Error('unused')
        }
      }),
      BymaxAiTokensAdminModule.forRoot()
    ]
  }).compile()
  await moduleRef.init()
  actions = moduleRef.get(AiTokensAdminActionsService)
  close = () => moduleRef.close()
}, 180_000)
afterAll(async () => {
  await close()
  await pg.stop()
})
beforeEach(() => {
  audits.length = 0
  broken.getWindow = false
})

/** The code a rejection carries. */
async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
    return undefined
  } catch (error) {
    return ((error as AiTokensException).getResponse() as AiTokensErrorResponse).error.code
  }
}

/** The audit actions recorded so far. */
function recorded(): string[] {
  return audits.map((event) => String((event.data as { action?: unknown }).action))
}

const SAVE = {
  tenantId: 'e2e',
  scope: { type: 'user' as const, id: 'u1' },
  limit: { amount: { nanoUsd: '10000000000' } },
  window: 'day' as const,
  actor: 'op-1'
}

describe('admin budget actions on PostgreSQL', () => {
  it('saves a budget, answers with its window at zero spend and audits once', async () => {
    const view = await actions.upsertBudget({ ...SAVE })
    expect(view.status).not.toBeNull()
    expect(view.status?.usedFraction).toBe(0)
    expect(recorded()).toHaveLength(1)
  })

  it('answers status null, with the write standing, when the window cannot be read', async () => {
    broken.getWindow = true
    const view = await actions.upsertBudget({ ...SAVE, scope: { type: 'user', id: 'u2' } })
    expect(view.status).toBeNull()
    expect(recorded()).toHaveLength(1)
    broken.getWindow = false
    const again = await actions.upsertBudget({
      ...SAVE,
      id: view.id,
      scope: { type: 'user', id: 'u2' }
    })
    expect(again.id).toBe(view.id)
    expect(again.status).not.toBeNull()
  })

  it('rotates a budget to a start and answers with the new window', async () => {
    const saved = await actions.upsertBudget({ ...SAVE, scope: { type: 'user', id: 'u3' } })
    audits.length = 0
    const start = new Date(Math.floor((Date.now() - 3_600_000) / 1000) * 1000)
    const view = await actions.rotateBudgetWindow({
      tenantId: 'e2e',
      budgetId: saved.id,
      newWindowStart: start,
      actor: 'op-1'
    })
    expect(view.anchorAt).toBe(start.toISOString())
    expect(view.status?.windowStart).toBe(start.toISOString())
    expect(recorded()).toHaveLength(1)
  })

  it('starts the spend of a month budget again from zero when it is rotated to a past mid-month date', async () => {
    const saved = await actions.upsertBudget({
      ...SAVE,
      scope: { type: 'user', id: 'u-month' },
      window: 'month',
      limit: { amount: { nanoUsd: '100' } }
    })
    const now = new Date()
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
    await pg.store.adjustWindow(saved.id, monthStart, { nanoUsd: 100n, tokens: 0, count: 0 })
    const anchor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 11))
    const view = await actions.rotateBudgetWindow({
      tenantId: 'e2e',
      budgetId: saved.id,
      newWindowStart: anchor,
      actor: 'op-1'
    })
    expect(view.status?.windowStart).not.toBe(monthStart.toISOString())
    expect(view.status?.spent.nanoUsd).toBe('0')
  })

  it('removes its own budget and treats another tenant as an unknown id', async () => {
    const saved = await actions.upsertBudget({ ...SAVE, scope: { type: 'user', id: 'u4' } })
    audits.length = 0
    expect(
      await actions.removeBudget({ tenantId: 'tenant-b', budgetId: saved.id, actor: 'op-1' })
    ).toEqual({
      budgetId: saved.id,
      removed: false
    })
    expect(
      await codeOf(
        actions.rotateBudgetWindow({ tenantId: 'tenant-b', budgetId: saved.id, actor: 'op-1' })
      )
    ).toBe('AI_TOKENS_INVALID_CONFIG')
    expect(audits).toEqual([])
    expect(
      await actions.removeBudget({ tenantId: 'e2e', budgetId: saved.id, actor: 'op-1' })
    ).toEqual({
      budgetId: saved.id,
      removed: true
    })
    expect(recorded()).toHaveLength(1)
    expect(
      await actions.removeBudget({ tenantId: 'e2e', budgetId: saved.id, actor: 'op-1' })
    ).toEqual({
      budgetId: saved.id,
      removed: false
    })
  })

  it('saves a count cap of 2147483647 and refuses one above the column before PostgreSQL does', async () => {
    const top = await actions.upsertBudget({
      ...SAVE,
      scope: { type: 'user', id: 'u5' },
      limit: { count: 2_147_483_647 }
    })
    expect(top.limit.count).toBe(2_147_483_647)
    audits.length = 0
    const refused = actions.upsertBudget({
      ...SAVE,
      scope: { type: 'user', id: 'u6' },
      limit: { count: 2_147_483_648 }
    })
    await expect(refused).rejects.toMatchObject({
      response: { error: { code: 'AI_TOKENS_INVALID_QUERY', details: { argument: 'limit.count' } } }
    })
    expect(audits).toEqual([])
  })
})
