/**
 * @fileoverview `PrismaAiTokensStore.replace` over a scripted client: which statements it runs and in which order, what it answers
 * for a created, a replaced and a foreign row, and how often it tries again when the row it found is gone before it can be locked.
 * @layer prisma
 */

import type { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { callerRefusalArgument } from '../shared/utils/caller-refusal'
import type { BudgetRow } from './adapter-sql'
import { REPLACE_ATTEMPTS } from './budget-replace'
import { PrismaAiTokensStore } from './index'

const WHEN = new Date('2026-06-15T00:00:00.000Z')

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

/** A store whose transaction answers each statement from `script`, in order, and notes the text of each. */
function scripted(script: BudgetRow[][]): { store: PrismaAiTokensStore; statements: string[] } {
  const statements: string[] = []
  const answers = [...script]
  const run = <T>(text: string): Promise<T> => {
    statements.push(
      text.trim().split(/\s+/).slice(0, 2).join(' ') +
        (text.includes('FOR NO KEY UPDATE') ? ' FOR NO KEY UPDATE' : '')
    )
    return Promise.resolve((answers.shift() ?? []) as T)
  }
  const tx = { $queryRawUnsafe: run, $executeRawUnsafe: () => Promise.resolve(0) }
  const client: ConstructorParameters<typeof PrismaAiTokensStore>[0] = {
    ...tx,
    $transaction: (fn) => fn(tx)
  }
  return { store: new PrismaAiTokensStore(client), statements }
}

function input(id?: string): Parameters<PrismaAiTokensStore['replace']>[0] {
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

describe('PrismaAiTokensStore.upsert', () => {
  it('answers the row its one statement wrote', async () => {
    const { store, statements } = scripted([[row({ limitNanoUsd: 2n })]])
    expect((await store.upsert(input('b-1'))).limitNanoUsd).toBe(2n)
    expect(statements).toHaveLength(1)
  })
})

describe('PrismaAiTokensStore.replace', () => {
  it('answers the inserted row as created, with no previous budget', async () => {
    const { store, statements } = scripted([[row({ limitNanoUsd: 2n })]])
    const result = await store.replace(input('b-1'))
    expect(result.previous).toBeNull()
    expect(result.budget.limitNanoUsd).toBe(2n)
    expect(statements).toHaveLength(1)
  })

  it('locks the row that was there, updates it, and answers it as the previous budget', async () => {
    const { store, statements } = scripted([
      [],
      [row({ limitNanoUsd: 1n })],
      [row({ limitNanoUsd: 2n })]
    ])
    const result = await store.replace(input('b-1'))
    expect(result.previous?.limitNanoUsd).toBe(1n)
    expect(result.budget.limitNanoUsd).toBe(2n)
    expect(statements).toEqual(['INSERT INTO', 'SELECT * FOR NO KEY UPDATE', 'UPDATE "ai_budgets"'])
  })

  it('refuses a row of another tenant, names the id the caller gave, and updates nothing', async () => {
    const { store, statements } = scripted([[], [row({ tenantId: 'other' })]])
    const error = await thrown(store.replace(input('b-1')))
    expect(codeOf(error)).toBe('AI_TOKENS_INVALID_CONFIG')
    expect(callerRefusalArgument(error)).toBe('id')
    expect(error.getResponse()).toMatchObject({
      error: { details: { reason: 'budget id is not available' } }
    })
    expect(statements).toHaveLength(2)
  })

  it('does not name an id the caller never gave', async () => {
    const { store } = scripted([[], [row({ tenantId: 'other' })]])
    expect(callerRefusalArgument(await thrown(store.replace(input())))).toBeUndefined()
  })

  it('inserts again when the row it found was removed before it could be locked', async () => {
    const { store, statements } = scripted([[], [], [row()]])
    const result = await store.replace(input('b-1'))
    expect(result.previous).toBeNull()
    expect(statements).toHaveLength(3)
  })

  it('tries again when the row is removed between the lock and the update', async () => {
    const { store } = scripted([[], [row()], [], [row({ limitNanoUsd: 2n })]])
    expect((await store.replace(input('b-1'))).previous).toBeNull()
  })

  it('gives up with a store error once the attempts are spent', async () => {
    const { store, statements } = scripted(Array.from({ length: 2 * REPLACE_ATTEMPTS }, () => []))
    const error = await thrown(store.replace(input('b-1')))
    expect(codeOf(error)).toBe('AI_TOKENS_STORE_ERROR')
    expect(statements).toHaveLength(2 * REPLACE_ATTEMPTS)
  })
})
