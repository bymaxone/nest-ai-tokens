/**
 * @fileoverview E2E: the admin price listing walked by cursor on a real PostgreSQL, over rows a host stored with a service tier and an
 * operation outside the enums. Every row is listed once, in key order, with the value it was stored with, and the walk loses none after
 * the off-enum row; a hand-made cursor with a NUL character or an oversized value is refused naming `cursor`, not by the database.
 * @layer test
 */

import { Test } from '@nestjs/testing'
import { AiTokensException, BymaxAiTokensModule } from '@bymax-one/nest-ai-tokens'
import { BymaxAiTokensAdminModule } from '../../src/admin/admin.module'
import { AiTokensAdminService } from '../../src/admin/admin.service'
import { decodeCursor, queryId } from '../../src/admin/admin-cursor'
import { startPostgres, type PostgresFixture } from './harness'

let pg: PostgresFixture
let admin: AiTokensAdminService
let close: () => Promise<void>

beforeAll(async () => {
  pg = await startPostgres()
  const moduleRef = await Test.createTestingModule({
    imports: [
      BymaxAiTokensModule.forRoot({
        store: pg.store,
        scopeResolver: (): never => {
          throw new Error('unused')
        }
      }),
      BymaxAiTokensAdminModule.forRoot()
    ]
  }).compile()
  await moduleRef.init()
  admin = moduleRef.get(AiTokensAdminService)
  close = () => moduleRef.close()
}, 180_000)

afterAll(async () => {
  await close()
  await pg.stop()
})

/** Insert one price row of the given tuple, in force from the start of 2026. */
async function insert(id: string, model: string, operation: string, tier: string): Promise<void> {
  await pg.prisma.$executeRawUnsafe(
    'INSERT INTO "ai_model_prices" ("id", "provider", "model", "operation", "serviceTier", "effectiveFrom") VALUES ($1, $2, $3, $4, $5, $6::timestamp)',
    id,
    'openai',
    model,
    operation,
    tier,
    '2026-01-01T00:00:00.000Z'
  )
}

/** Every row a one-row-per-page walk lists, as `[id, operation, serviceTier]`. */
async function walk(): Promise<string[][]> {
  const seen: string[][] = []
  let cursor: string | undefined
  for (let guard = 0; guard < 20; guard += 1) {
    const page = await admin.listPrices({
      at: new Date('2026-07-01T00:00:00.000Z'),
      limit: 1,
      ...(cursor === undefined ? {} : { cursor })
    })
    seen.push(...page.items.map((item) => [item.id, item.operation, item.serviceTier]))
    if (page.nextCursor === null) return seen
    cursor = page.nextCursor
  }
  throw new Error('a walk that never ends')
}

describe('admin price listing over off-enum rows on PostgreSQL', () => {
  beforeEach(async () => {
    await pg.prisma.$executeRawUnsafe('TRUNCATE TABLE "ai_model_prices"')
    await insert('p1', 'm1', 'chat', 'standard')
    await insert('p2', 'm2', 'chat', 'priority-beta')
    await insert('p3', 'm3', 'dance', 'standard')
    await insert('p4', 'm4', 'chat', 'standard')
  })

  /** Invariant: a row stored with a tier or an operation of the host's own is listed once, as stored, and no later row is lost. */
  it('walks every row once and lists the stored values', async () => {
    expect(await walk()).toEqual([
      ['p1', 'chat', 'standard'],
      ['p2', 'chat', 'priority-beta'],
      ['p3', 'dance', 'standard'],
      ['p4', 'chat', 'standard']
    ])
  })

  /** Invariant: a hand-made cursor with a NUL or an oversized value in a text field is refused by the read, never by the database. */
  it.each([0, 1, 2, 3])(
    'refuses a NUL and an oversized value in field %i of a cursor',
    async (index) => {
      const at = new Date('2026-07-01T00:00:00.000Z')
      const first = await admin.listPrices({ at, limit: 1 })
      const id = queryId({ read: 'prices', includeScheduled: false, at: at.toISOString() })
      const position = [...decodeCursor(first.nextCursor, id)]
      for (const value of [`${position[index] ?? ''}\u0000`, 'x'.repeat(5000)]) {
        const made = [...position]
        made[index] = value
        const cursor = Buffer.from(JSON.stringify({ v: 1, q: id, k: made }), 'utf8').toString(
          'base64url'
        )
        const refused = await admin.listPrices({ at, limit: 1, cursor }).then(
          () => undefined,
          (error: unknown) => error
        )
        expect(refused).toBeInstanceOf(AiTokensException)
        expect((refused as AiTokensException).getResponse()).toMatchObject({
          error: { code: 'AI_TOKENS_INVALID_QUERY', details: { argument: 'cursor' } }
        })
      }
    }
  )
})
