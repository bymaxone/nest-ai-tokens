/**
 * @fileoverview The two optional reads of the PostgreSQL store that the observability subpath uses: the count of the holds that
 * are pending now, and a liveness ping. Each is driven through a fake client that records the statement it was given.
 * @layer prisma
 */

import { AiTokensException } from '../server/errors'
import { PrismaAiTokensStore } from './index'
import { activeHoldsSql, pingSql } from './ledger-statements'
import type { PrismaRawClient } from './raw-client'

/** A client that answers every query with `rows` and records the text it was sent. */
function clientAnswering(rows: unknown): { client: PrismaRawClient; sent: string[] } {
  const sent: string[] = []
  const client = {
    $queryRawUnsafe: (text: string): Promise<unknown> => {
      sent.push(text)
      return Promise.resolve(rows)
    },
    $executeRawUnsafe: (): Promise<number> => Promise.resolve(0),
    $transaction: (): Promise<never> => Promise.reject(new Error('no transaction expected'))
  } as unknown as PrismaRawClient
  return { client, sent }
}

describe('PrismaAiTokensStore liveness reads', () => {
  /** The gauge reads a number, so the pending count of the statement is returned as one. */
  it('counts the pending holds with one statement that selects only pending rows', async () => {
    const { client, sent } = clientAnswering([{ holds: 7 }])
    await expect(new PrismaAiTokensStore(client).countActiveHolds()).resolves.toBe(7)
    expect(sent).toEqual([activeHoldsSql().text])
    expect(activeHoldsSql().text).toContain(`"status" = 'pending'`)
    expect(activeHoldsSql().text).toContain('COUNT(*)')
  })

  /** A driver may hand a count back as a bigint or as text; both are the same number. */
  it('accepts a count the driver returns as a bigint or as text', async () => {
    await expect(
      new PrismaAiTokensStore(clientAnswering([{ holds: 12n }]).client).countActiveHolds()
    ).resolves.toBe(12)
    await expect(
      new PrismaAiTokensStore(clientAnswering([{ holds: '3' }]).client).countActiveHolds()
    ).resolves.toBe(3)
  })

  /** An aggregate with no row has nothing pending. */
  it('counts zero when the statement returns no row', async () => {
    await expect(
      new PrismaAiTokensStore(clientAnswering([]).client).countActiveHolds()
    ).resolves.toBe(0)
  })

  /** A failing database is a typed store error, as for every other method. */
  it('fails the count with a typed store error when the driver fails', async () => {
    const client = {
      $queryRawUnsafe: () => Promise.reject(new Error('boom host=db.internal'))
    } as unknown as PrismaRawClient
    const failed: unknown = await new PrismaAiTokensStore(client)
      .countActiveHolds()
      .catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(AiTokensException)
    expect((failed as Error).message).not.toContain('db.internal')
  })

  /** The ping sends the statement that reads no table, and nothing else. */
  it('pings with the one statement that reads no table', async () => {
    const { client, sent } = clientAnswering([{ '?column?': 1 }])
    await expect(new PrismaAiTokensStore(client).ping()).resolves.toBeUndefined()
    expect(sent).toEqual([pingSql().text])
    expect(pingSql().text).toBe('SELECT 1')
  })

  /** A signal that was aborted before the call sends nothing. */
  it('sends nothing for a signal that was already aborted', async () => {
    const { client, sent } = clientAnswering([])
    const controller = new AbortController()
    controller.abort()
    await expect(new PrismaAiTokensStore(client).ping(controller.signal)).rejects.toBeInstanceOf(
      AiTokensException
    )
    expect(sent).toEqual([])
  })

  /** A database that never answers must not hold the ping once the caller aborts. */
  it('rejects a ping that is pending when its signal aborts', async () => {
    const client = {
      $queryRawUnsafe: () => new Promise<never>(() => undefined)
    } as unknown as PrismaRawClient
    const controller = new AbortController()
    const pending = new PrismaAiTokensStore(client).ping(controller.signal)
    controller.abort()
    await expect(pending).rejects.toBeInstanceOf(AiTokensException)
  })

  /** A live signal does not stop the ping. */
  it('pings with a signal that is not aborted', async () => {
    const { client, sent } = clientAnswering([])
    await expect(
      new PrismaAiTokensStore(client).ping(new AbortController().signal)
    ).resolves.toBeUndefined()
    expect(sent).toHaveLength(1)
  })

  /** A failing database makes the ping fail, which is what a health indicator reports as down. */
  it('rejects the ping when the driver fails', async () => {
    const client = {
      $queryRawUnsafe: () => Promise.reject(new Error('down'))
    } as unknown as PrismaRawClient
    await expect(new PrismaAiTokensStore(client).ping()).rejects.toBeInstanceOf(AiTokensException)
  })
})
