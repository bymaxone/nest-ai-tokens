/**
 * @fileoverview The bound on exports as a host meets it, through `AiTokensAdminService`: the calls of one instance share the cap, a wallet
 * export and a usage export alike, and another instance does not.
 * @layer test
 */

import { Test } from '@nestjs/testing'
import { BymaxAiTokensModule } from '@bymax-one/nest-ai-tokens'
import type { AiTokensException, IAiTokensStore } from '@bymax-one/nest-ai-tokens'
import { destroyExportStreamsAfterEach } from '../../test/fakes/export-streams'
import { makeFullStore } from '../../test/fakes/full-store'
import { BymaxAiTokensAdminModule } from './admin.module'
import { AiTokensAdminService } from './admin.service'

destroyExportStreamsAfterEach()

type Compiled = Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>>

/** Every module a row booted, closed after the row so the hold reaper's timer does not outlive it. */
const booted: Compiled[] = []

afterEach(async () => {
  await Promise.all(booted.splice(0).map((moduleRef) => moduleRef.close()))
})

/** A store that answers no entry and no group, which is enough to open an export. */
function emptyStore(): IAiTokensStore {
  return {
    ...makeFullStore(),
    listEntriesAfter: () => Promise.resolve([]),
    summarize: () => Promise.resolve([])
  }
}

/** One admin service of its own, with room for one export at once. */
async function service(): Promise<AiTokensAdminService> {
  const moduleRef = await Test.createTestingModule({
    imports: [
      BymaxAiTokensModule.forRoot({
        store: emptyStore(),
        wallets: { creditRateNanoUsd: 1_000_000_000n },
        scopeResolver: () => {
          throw new Error('unused')
        }
      }),
      BymaxAiTokensAdminModule.forRoot({ maxConcurrentExports: 1 })
    ]
  }).compile()
  booted.push(moduleRef)
  await moduleRef.init()
  return moduleRef.get(AiTokensAdminService)
}

const WALLET = { tenantId: 't1', owner: { type: 'user', id: 'u1' } }
const USAGE = {
  tenantId: 't1',
  from: new Date('2026-01-01T00:00:00.000Z'),
  to: new Date('2026-02-01T00:00:00.000Z'),
  groupBy: ['feature']
}

/** The code a promise is refused with, or `undefined` when it is not. */
async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
  } catch (error) {
    return ((error as AiTokensException).getResponse() as { error: { code: string } }).error.code
  }
  return undefined
}

describe('the exports of an admin service', () => {
  /** The cap is the instance's: an open wallet export takes the slot a usage export would need, and a second instance has its own. */
  it('shares the cap between the calls of one instance and not with another', async () => {
    const first = await service()
    const second = await service()
    await first.exportWalletEntries(WALLET, 'csv')
    expect(await codeOf(first.exportUsageSummary(USAGE, 'csv'))).toBe('AI_TOKENS_EXPORT_BUSY')
    expect(await codeOf(first.exportWalletEntries(WALLET, 'json'))).toBe('AI_TOKENS_EXPORT_BUSY')
    expect(await codeOf(second.exportUsageSummary(USAGE, 'csv'))).toBeUndefined()
  })
})
