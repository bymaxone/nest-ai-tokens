/**
 * @fileoverview `PrismaAiTokensStore.upsertPriceVersion`: the lock comes first, the history is read in the same transaction after
 * it, the rule's date is the one written, and a rule that throws leaves the transaction with no write.
 * @layer prisma
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import { PrismaAiTokensStore } from './index'

const NOW = new Date('2026-06-01T00:00:00.000Z')
const LATER = new Date('2026-07-01T00:00:00.000Z')

/** A stored row of the tuple, ending at `effectiveTo`. */
function storedRow(id: string, effectiveTo: Date | null): Record<string, unknown> {
  return {
    id,
    provider: 'openai',
    model: 'gpt-5',
    operation: 'chat',
    serviceTier: 'standard',
    inputNanoUsdPerMillion: 1n,
    outputNanoUsdPerMillion: 0n,
    cacheReadNanoUsdPerMillion: 0n,
    cacheWrite5mNanoUsdPerMillion: 0n,
    cacheWrite1hNanoUsdPerMillion: 0n,
    reasoningNanoUsdPerMillion: 0n,
    audioInNanoUsdPerMillion: 0n,
    audioOutNanoUsdPerMillion: 0n,
    imageInNanoUsdPerMillion: 0n,
    imageOutNanoUsdPerMillion: 0n,
    tierThresholdTokens: null,
    tierInputNanoUsdPerMillion: null,
    tierOutputNanoUsdPerMillion: null,
    unitRates: null,
    currency: 'USD',
    effectiveFrom: NOW,
    effectiveTo,
    source: 'manual'
  }
}

/** A client whose transaction records each statement in order and answers a history of one row. */
function recordingClient(): {
  client: ConstructorParameters<typeof PrismaAiTokensStore>[0]
  statements: string[]
  params: unknown[][]
} {
  const statements: string[] = []
  const params: unknown[][] = []
  const tx = {
    $queryRawUnsafe: <T>(text: string, ...values: unknown[]): Promise<T> => {
      statements.push(text)
      params.push(values)
      return Promise.resolve(
        (text.includes('INSERT') ? [storedRow('new', null)] : [storedRow('old', null)]) as T
      )
    },
    $executeRawUnsafe: (text: string, ...values: unknown[]): Promise<number> => {
      statements.push(text)
      params.push(values)
      return Promise.resolve(1)
    }
  }
  const client: ConstructorParameters<typeof PrismaAiTokensStore>[0] = {
    $queryRawUnsafe: () => Promise.reject(new Error('outside the transaction')),
    $executeRawUnsafe: () => Promise.reject(new Error('outside the transaction')),
    $transaction: <R>(fn: (executor: typeof tx) => Promise<R>): Promise<R> => fn(tx)
  }
  return { client, statements, params }
}

const input = { provider: 'openai', model: 'gpt-5', operation: 'chat' } as const

describe('PrismaAiTokensStore.upsertPriceVersion', () => {
  it('locks, reads the history, then closes and inserts at the date the rule answers', async () => {
    const { client, statements, params } = recordingClient()
    let seen: readonly { id: string }[] = []
    await new PrismaAiTokensStore(client).upsertPriceVersion(
      { ...input, effectiveFrom: NOW },
      (history: readonly { id: string }[]) => {
        seen = history
        return { effectiveFrom: LATER }
      }
    )
    expect(statements.map((text) => text.trim().split(/\s+/)[0])).toEqual([
      'SELECT',
      'SELECT',
      'UPDATE',
      'INSERT'
    ])
    expect(statements[0]).toContain('pg_advisory_xact_lock')
    expect(statements[1]).toContain('FROM "ai_model_prices"')
    expect(seen.map((row) => row.id)).toEqual(['old'])
    expect(params[2]).toContain(LATER.toISOString())
    expect(params[2]).not.toContain(NOW.toISOString())
    expect(params[3]).toContain(LATER.toISOString())
  })

  it('writes nothing when the rule refuses, and rejects with its error', async () => {
    const { client, statements } = recordingClient()
    const refusal = new AiTokensException('AI_TOKENS_INVALID_CONFIG', undefined, {
      reason: 'refused by the rule'
    })
    await expect(
      new PrismaAiTokensStore(client).upsertPriceVersion(input, () => {
        throw refusal
      })
    ).rejects.toBe(refusal)
    expect(statements).toHaveLength(2)
  })

  it('writes the plain upsertPrice convenience at the date of its input', async () => {
    const { client, statements, params } = recordingClient()
    await new PrismaAiTokensStore(client).upsertPrice({ ...input, effectiveFrom: NOW })
    expect(statements.map((text) => text.trim().split(/\s+/)[0])).toEqual([
      'SELECT',
      'SELECT',
      'UPDATE',
      'INSERT'
    ])
    expect(params[2]).toContain(NOW.toISOString())
  })
})
