/**
 * @fileoverview The managed writes of `PrismaAiTokensStore` over a scripted client: each is one transaction that locks the row of the
 * budget before it writes, judges the tenant before the manager, leaves a refused budget and its windows as they were, and writes a
 * save's manager only through the save.
 * @layer prisma
 */

import type { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { callerRefusalArgument } from '../shared/utils/caller-refusal'
import type { BudgetRow } from './adapter-sql'
import { REPLACE_ATTEMPTS } from './budget-replace'
import { PrismaAiTokensStore } from './index'

const WHEN = new Date('2026-06-15T00:00:00.000Z')
const KEY = { tenantId: 't1', id: 'b-1' }

function row(over: Partial<BudgetRow> = {}): BudgetRow {
  return {
    id: 'b-1',
    tenantId: 't1',
    scopeType: 'user',
    scopeId: 'u1',
    features: [],
    limitNanoUsd: 1n,
    limitTokens: null,
    limitCount: null,
    window: 'day',
    anchorAt: null,
    expiresAt: null,
    softThresholds: [],
    policy: 'block',
    managedBy: null,
    createdAt: WHEN,
    updatedAt: WHEN,
    ...over
  }
}

/** A store whose transaction answers each query from `script`, in order, and notes the text of every statement, reads and writes. */
function scripted(script: BudgetRow[][]): {
  store: PrismaAiTokensStore
  statements: string[]
  values: unknown[][]
} {
  const statements: string[] = []
  const values: unknown[][] = []
  const answers = [...script]
  const tx = {
    $queryRawUnsafe: <T>(text: string, ...bound: unknown[]): Promise<T> => {
      statements.push(text.replace(/\s+/g, ' ').trim())
      values.push(bound)
      return Promise.resolve((answers.shift() ?? []) as T)
    },
    $executeRawUnsafe: (text: string, ...bound: unknown[]): Promise<number> => {
      statements.push(text.replace(/\s+/g, ' ').trim())
      values.push(bound)
      return Promise.resolve(0)
    }
  }
  const client: ConstructorParameters<typeof PrismaAiTokensStore>[0] = {
    ...tx,
    $transaction: (fn) => fn(tx)
  }
  return { store: new PrismaAiTokensStore(client), statements, values }
}

function definition(id?: string): Parameters<PrismaAiTokensStore['replaceManaged']>[0] {
  return {
    ...(id === undefined ? {} : { id }),
    tenantId: 't1',
    scope: { type: 'user', id: 'u1' },
    limitNanoUsd: 2n,
    window: 'day',
    softThresholds: [],
    policy: 'block'
  }
}

async function thrown(promise: Promise<unknown>): Promise<AiTokensException> {
  try {
    await promise
  } catch (error) {
    return error as AiTokensException
  }
  throw new Error('expected a rejection')
}

const codeOf = (error: AiTokensException): string =>
  (error.getResponse() as { error: { code: string } }).error.code

const verbs = (statements: string[]): string[] =>
  statements.map((text) => text.split(' ').slice(0, 2).join(' '))

describe('PrismaAiTokensStore.replaceManaged', () => {
  it('creates the budget and writes its manager in the same transaction', async () => {
    const { store, statements } = scripted([[row()], [row({ managedBy: 'platform' })]])
    const saved = await store.replaceManaged(definition('b-1'), 'platform')
    expect(saved.previous).toBeNull()
    expect(saved.budget.managedBy).toBe('platform')
    expect(verbs(statements)).toEqual(['INSERT INTO', 'UPDATE "ai_budgets"'])
    expect(statements[1]).toContain('"managedBy"')
    expect(statements[1]).toContain('"updatedAt"')
  })

  it('answers the stored row when the claim answers no row', async () => {
    const { store } = scripted([[row()], []])
    expect((await store.replaceManaged(definition('b-1'), 'platform')).budget.id).toBe('b-1')
  })

  it('replaces a row the same manager holds, after locking it, and answers the row it replaced', async () => {
    const held = row({ managedBy: 'platform' })
    const { store, statements } = scripted([
      [],
      [held],
      [row({ limitNanoUsd: 2n })],
      [row({ limitNanoUsd: 2n, managedBy: 'platform' })]
    ])
    const saved = await store.replaceManaged(definition('b-1'), 'platform')
    expect(saved.previous?.limitNanoUsd).toBe(1n)
    expect(saved.budget.limitNanoUsd).toBe(2n)
    expect(statements[1]).toContain('FOR NO KEY UPDATE')
    expect(verbs(statements).slice(-2)).toEqual(['UPDATE "ai_budgets"', 'UPDATE "ai_budgets"'])
  })

  it('claims a row that has no manager', async () => {
    const { store } = scripted([[], [row()], [row()], [row({ managedBy: 'platform' })]])
    expect((await store.replaceManaged(definition('b-1'), 'platform')).budget.managedBy).toBe(
      'platform'
    )
  })

  it('refuses a row of another manager and writes nothing after the lock', async () => {
    const { store, statements } = scripted([[], [row({ managedBy: 'platform' })]])
    const error = await thrown(store.replaceManaged(definition('b-1'), 'tenant'))
    expect(codeOf(error)).toBe('AI_TOKENS_BUDGET_MANAGED')
    expect(JSON.stringify(error.getResponse())).not.toContain('platform')
    expect(verbs(statements)).toEqual(['INSERT INTO', 'SELECT *'])
  })

  it("judges the tenant before the manager, so another tenant's manager is never revealed", async () => {
    const { store } = scripted([[], [row({ tenantId: 't2', managedBy: 'platform' })]])
    const error = await thrown(store.replaceManaged(definition('b-1'), 'tenant'))
    expect(codeOf(error)).toBe('AI_TOKENS_INVALID_CONFIG')
    expect(callerRefusalArgument(error)).toBe('id')
    expect(
      (error.getResponse() as { error: { details: { reason: string } } }).error.details.reason
    ).toBe('budget id is not available')
  })

  it("does not mark the refusal as the caller's when the store made up the id", async () => {
    const { store } = scripted([[], [row({ tenantId: 't2' })]])
    const error = await thrown(store.replaceManaged(definition(), 'tenant'))
    expect(callerRefusalArgument(error)).toBeUndefined()
  })

  it('tries again when the row is gone before it is locked or updated, and gives up after the attempts', async () => {
    const script: BudgetRow[][] = []
    for (let i = 0; i < REPLACE_ATTEMPTS; i += 1) script.push([], [])
    const { store, statements } = scripted(script)
    expect(codeOf(await thrown(store.replaceManaged(definition('b-1'), 'platform')))).toBe(
      'AI_TOKENS_STORE_ERROR'
    )
    expect(statements).toHaveLength(REPLACE_ATTEMPTS * 2)
  })

  it('tries again when the update of a locked row answers no row', async () => {
    const { store } = scripted([
      [],
      [row()],
      [],
      [row()],
      [row({ limitNanoUsd: 2n })],
      [row({ limitNanoUsd: 2n, managedBy: 'platform' })]
    ])
    const saved = await store.replaceManaged(definition('b-1'), 'platform')
    expect(saved.budget.limitNanoUsd).toBe(2n)
  })
})

describe('PrismaAiTokensStore.removeManaged', () => {
  it('locks the budget for removal first, then deletes its windows and then the budget, and answers the row', async () => {
    const { store, statements } = scripted([[row({ managedBy: 'platform' })]])
    const removed = await store.removeManaged(KEY, 'platform')
    expect(removed?.managedBy).toBe('platform')
    expect(statements[0]).toMatch(/^SELECT .* FOR UPDATE/)
    expect(verbs(statements)).toEqual(['SELECT *', 'DELETE FROM', 'DELETE FROM'])
    expect(statements[1]).toContain('ai_budget_windows')
    expect(statements[2]).toContain('"ai_budgets"')
  })

  it('removes a row that has no manager, whoever asks, and never claims it', async () => {
    const { store, statements } = scripted([[row()]])
    expect(await store.removeManaged(KEY, 'tenant')).not.toBeNull()
    expect(statements.some((text) => text.includes('"managedBy" ='))).toBe(false)
  })

  it('removes a managed row for a caller that names no manager', async () => {
    const { store } = scripted([[row({ managedBy: 'platform' })]])
    expect(await store.removeManaged(KEY)).not.toBeNull()
  })

  it('answers null for an id no row has, and for the row of another tenant, deleting nothing', async () => {
    const none = scripted([[]])
    expect(await none.store.removeManaged(KEY, 'tenant')).toBeNull()
    const foreign = scripted([[row({ tenantId: 't2', managedBy: 'platform' })]])
    expect(await foreign.store.removeManaged(KEY, 'tenant')).toBeNull()
    expect(verbs(none.statements)).toEqual(['SELECT *'])
    expect(verbs(foreign.statements)).toEqual(['SELECT *'])
  })

  it("refuses another manager's row and deletes nothing", async () => {
    const { store, statements } = scripted([[row({ managedBy: 'platform' })]])
    expect(codeOf(await thrown(store.removeManaged(KEY, 'tenant')))).toBe(
      'AI_TOKENS_BUDGET_MANAGED'
    )
    expect(verbs(statements)).toEqual(['SELECT *'])
  })
})

describe('PrismaAiTokensStore.remove', () => {
  it('deletes the windows and then the budget of the tenant', async () => {
    const { store, statements } = scripted([])
    await store.remove(KEY)
    expect(verbs(statements)).toEqual(['DELETE FROM', 'DELETE FROM'])
    expect(statements[0]).toContain('ai_budget_windows')
  })
})

describe('PrismaAiTokensStore.rotate', () => {
  const change = { anchorAt: WHEN, windowStart: WHEN }

  it('locks the row, moves only the anchor and starts the window, in one transaction', async () => {
    const { store, statements } = scripted([[row()], [row({ anchorAt: WHEN })]])
    const stored = await store.rotate(KEY, change)
    expect(stored?.anchorAt).toEqual(WHEN)
    expect(verbs(statements)).toEqual(['SELECT *', 'UPDATE "ai_budgets"', 'INSERT INTO'])
    expect(statements[0]).toContain('FOR NO KEY UPDATE')
    expect(statements[1]).toContain('"anchorAt"')
    expect(statements[1]).not.toContain('"limitNanoUsd"')
    expect(statements[1]).toContain('"updatedAt"')
  })

  it('rotates a managed row for the same manager, and for a caller that names none', async () => {
    const held = row({ managedBy: 'platform' })
    const named = scripted([[held], [held]])
    expect(await named.store.rotate(KEY, { ...change, managedBy: 'platform' })).not.toBeNull()
    const unnamed = scripted([[held], [held]])
    expect(await unnamed.store.rotate(KEY, change)).not.toBeNull()
  })

  it("refuses another manager's row and writes nothing", async () => {
    const { store, statements } = scripted([[row({ managedBy: 'platform' })]])
    expect(codeOf(await thrown(store.rotate(KEY, { ...change, managedBy: 'tenant' })))).toBe(
      'AI_TOKENS_BUDGET_MANAGED'
    )
    expect(verbs(statements)).toEqual(['SELECT *'])
  })

  it("answers null for a row that is gone or another tenant's, before it looks at the manager", async () => {
    const none = scripted([[]])
    expect(await none.store.rotate(KEY, { ...change, managedBy: 'tenant' })).toBeNull()
    const foreign = scripted([[row({ tenantId: 't2', managedBy: 'platform' })]])
    expect(await foreign.store.rotate(KEY, { ...change, managedBy: 'tenant' })).toBeNull()
  })

  it('answers null when the update finds no row after the lock', async () => {
    const { store } = scripted([[row()], []])
    expect(await store.rotate(KEY, change)).toBeNull()
  })
})

describe('the lock of a removal and of a rotation', () => {
  /** The lock statement names the tenant, so a row of another tenant is never selected, and so never locked. */
  it('selects the row of the tenant, and binds the tenant, for a removal', async () => {
    const { store, statements, values } = scripted([[row()]])
    await store.removeManaged(KEY, undefined)
    expect(statements[0]).toMatch(/WHERE "id" = \$1 AND "tenantId" = \$2 FOR UPDATE$/)
    expect(values[0]).toEqual(['b-1', 't1'])
  })

  it('selects the row of the tenant, and binds the tenant, for a rotation', async () => {
    const { store, statements, values } = scripted([[row()], [row()]])
    await store.rotate(KEY, { anchorAt: WHEN, windowStart: WHEN })
    expect(statements[0]).toMatch(/WHERE "id" = \$1 AND "tenantId" = \$2 FOR NO KEY UPDATE$/)
    expect(values[0]).toEqual(['b-1', 't1'])
  })
})
