/**
 * @fileoverview `PrismaAiTokensStore.upsert` of a budget: the refusal of an id the statement did not write names `id` only when the
 * caller gave one, so a store that returns no row for a save with no id stays a configuration error.
 * @layer prisma
 */

import type { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { callerRefusalArgument } from '../shared/utils/caller-refusal'
import { PrismaAiTokensStore } from './index'

/** A store over a client whose statements all answer no row. */
function storeAnsweringNoRow(): PrismaAiTokensStore {
  const client: ConstructorParameters<typeof PrismaAiTokensStore>[0] = {
    $queryRawUnsafe: <T>(): Promise<T> => Promise.resolve([] as T),
    $executeRawUnsafe: () => Promise.resolve(0),
    $transaction: () => Promise.reject(new Error('unused'))
  }
  return new PrismaAiTokensStore(client)
}

/** The input of a save of a budget with one cap. */
function input(id?: string): Parameters<PrismaAiTokensStore['upsert']>[0] {
  return {
    ...(id === undefined ? {} : { id }),
    tenantId: 't1',
    scope: { type: 'user', id: 'u1' },
    limitNanoUsd: 1n,
    window: 'day',
    softThresholds: [],
    policy: 'block'
  }
}

/** What the store throws for `given`. */
async function refusalOf(given?: string): Promise<AiTokensException> {
  try {
    await storeAnsweringNoRow().upsert(input(given))
  } catch (error) {
    return error as AiTokensException
  }
  throw new Error('expected a refusal')
}

describe('PrismaAiTokensStore.upsert: a statement that wrote no row', () => {
  it('names the id the caller gave', async () => {
    const error = await refusalOf('b-1')
    expect((error.getResponse() as { error: { code: string } }).error.code).toBe(
      'AI_TOKENS_INVALID_CONFIG'
    )
    expect(callerRefusalArgument(error)).toBe('id')
  })

  it('names no id when the caller gave none, so it stays a store fault', async () => {
    const error = await refusalOf()
    expect((error.getResponse() as { error: { code: string } }).error.code).toBe(
      'AI_TOKENS_INVALID_CONFIG'
    )
    expect(callerRefusalArgument(error)).toBeUndefined()
  })
})
