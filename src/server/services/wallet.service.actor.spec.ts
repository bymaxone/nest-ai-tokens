/**
 * @fileoverview The actor of the wallet's admin-plane calls: it reaches the audit hook and nothing else, a bad one is refused before
 * anything is written, a replay announces nothing, and a hook that throws never fails the write.
 * @layer server
 */

import { WalletService, type WalletEventHooks } from './wallet.service'
import { InMemoryWalletStore } from '../../../test/fakes/in-memory-wallet-store'
import {
  OPTIONS,
  REF,
  expectRejectCode,
  makeService
} from '../../../test/fakes/wallet-service-fixtures'

const GRANT = { amountNanoUsd: 100n, idempotencyKey: 'g1', reason: 'seed' }
const ADJUST = { amountNanoUsd: 5n, idempotencyKey: 'a1', reason: 'fix' }

describe('WalletService actor', () => {
  /** A grant with an actor passes it to the audit hook, as the third argument. */
  it('hands the actor of a grant to the audit hook', async () => {
    const { service, audits } = makeService()
    await service.grant(REF, { ...GRANT, actor: 'ops@example.com' })
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      action: 'ai_tokens.wallet.granted',
      actor: 'ops@example.com'
    })
  })

  /** An adjustment with an actor passes it to the audit hook. */
  it('hands the actor of an adjustment to the audit hook', async () => {
    const { service, audits } = makeService()
    await service.adjust(REF, { ...ADJUST, actor: 'ops@example.com' })
    expect(audits[0]).toMatchObject({
      action: 'ai_tokens.wallet.adjusted',
      actor: 'ops@example.com'
    })
  })

  /** A reconcile with an actor in its options passes it to the audit hook. */
  it('hands the actor of a reconcile to the audit hook', async () => {
    const { service, audits } = makeService()
    await service.grant(REF, GRANT)
    await service.reconcile(REF, { actor: 'ops@example.com' })
    expect(audits.at(-1)).toMatchObject({
      action: 'ai_tokens.wallet.reconciled',
      actor: 'ops@example.com'
    })
  })

  /** Without an actor the hook is called with two arguments: the event has no `actor` key at all. */
  it('calls the audit hook without an actor when none is given', async () => {
    const { service, audits } = makeService()
    await service.grant(REF, GRANT)
    await service.adjust(REF, ADJUST)
    await service.reconcile(REF)
    await service.reconcile(REF, {})
    expect(audits).toHaveLength(4)
    for (const audit of audits) expect('actor' in audit).toBe(false)
  })

  /** The actor is audit-only: no wallet entry holds it, whatever its shape. */
  it('keeps the actor out of the entries it writes', async () => {
    const { service, store } = makeService()
    const grant = await service.grant(REF, { ...GRANT, actor: 'ops' })
    const adjustment = await service.adjust(REF, { ...ADJUST, actor: 'ops' })
    const listed = await store.listEntries(REF)
    for (const entry of [grant, adjustment, ...listed.entries])
      expect(
        JSON.stringify(entry, (_key, value: unknown) => (typeof value === 'bigint' ? '0' : value))
      ).not.toContain('ops')
    expect(Object.keys(grant)).not.toContain('actor')
  })

  /** A replay with another actor is a replay: the entry is the first one, and exactly one grant event and one audit were emitted. */
  it('treats a grant replayed with another actor as a replay that announces nothing', async () => {
    const { service, granted, audits, store } = makeService()
    const first = await service.grant(REF, { ...GRANT, actor: 'alice' })
    const replay = await service.grant(REF, { ...GRANT, actor: 'bob' })
    expect(replay.id).toBe(first.id)
    expect(granted).toHaveLength(1)
    expect(audits).toHaveLength(1)
    expect(audits[0]?.actor).toBe('alice')
    expect((await store.listEntries(REF)).total).toBe(1)
  })

  /** A replay with no actor, after one with an actor, is the same replay. */
  it('treats a grant replayed without an actor as a replay', async () => {
    const { service, granted, audits } = makeService()
    await service.grant(REF, { ...GRANT, actor: 'alice' })
    await service.grant(REF, GRANT)
    expect(granted).toHaveLength(1)
    expect(audits).toHaveLength(1)
  })

  /** An adjustment replayed with another actor is a replay that announces nothing. */
  it('treats an adjustment replayed with another actor as a replay that announces nothing', async () => {
    const { service, audits } = makeService()
    const first = await service.adjust(REF, { ...ADJUST, actor: 'alice' })
    const replay = await service.adjust(REF, { ...ADJUST, actor: 'bob' })
    expect(replay.id).toBe(first.id)
    expect(audits).toHaveLength(1)
    expect(audits[0]?.actor).toBe('alice')
  })

  /** A key reused with another amount is still a conflict, whatever the actor. */
  it('still refuses a key reused with another payload', async () => {
    const { service } = makeService()
    await service.grant(REF, { ...GRANT, actor: 'alice' })
    await expectRejectCode(
      service.grant(REF, { ...GRANT, amountNanoUsd: 101n, actor: 'alice' }),
      'AI_TOKENS_IDEMPOTENCY_CONFLICT'
    )
  })

  /** A debit replayed after it emptied the wallet does not announce the depletion a second time. */
  it('announces the depletion of a debit once, not on its replay', async () => {
    const { service, depleted } = makeService()
    await service.grant(REF, GRANT)
    const debit = { amountNanoUsd: 100n, idempotencyKey: 'd1', reason: 'use' }
    await service.debit(REF, debit)
    await service.debit(REF, debit)
    expect(depleted).toHaveLength(1)
  })

  /** An actor that is not a valid one is refused before anything is written: the store holds no wallet. */
  it.each([
    ['a number', 7],
    ['an empty string', ''],
    ['a string over 256 characters', 'a'.repeat(257)],
    ['a NUL character', 'a\u0000b'],
    ['a line break', 'a\nb'],
    ['an escape', 'a\u001bb'],
    ['a C1 control character', 'a\u0085b'],
    ['a lone high surrogate', 'a\ud800b'],
    ['a lone low surrogate', 'a\udc00b']
  ])('refuses an actor that is %s before it writes', async (_label, actor) => {
    const { service, store, audits } = makeService()
    const bad = actor as unknown as string
    await expectRejectCode(service.grant(REF, { ...GRANT, actor: bad }), 'AI_TOKENS_INVALID_CONFIG')
    await expectRejectCode(
      service.adjust(REF, { ...ADJUST, actor: bad }),
      'AI_TOKENS_INVALID_CONFIG'
    )
    await expectRejectCode(service.reconcile(REF, { actor: bad }), 'AI_TOKENS_INVALID_CONFIG')
    expect(await store.getWallet(REF)).toBeNull()
    expect(audits).toHaveLength(0)
  })

  /** The limits themselves are valid: one character, 256 characters, and a pair of surrogates. */
  it.each([['x'], ['a'.repeat(256)], ['ops-\u{1f600}']])('accepts the actor %j', async (actor) => {
    const { service, audits } = makeService()
    await service.grant(REF, { ...GRANT, actor })
    expect(audits[0]?.actor).toBe(actor)
  })

  /** The options of a reconcile are an object. */
  it('refuses options that are not an object', async () => {
    const { service } = makeService()
    await expectRejectCode(
      service.reconcile(REF, 'ops' as unknown as { actor: string }),
      'AI_TOKENS_INVALID_CONFIG'
    )
  })

  /** An audit hook that throws, or rejects, never fails the write it is about. */
  it.each([
    [
      'throws',
      (): never => {
        throw new Error('hook down')
      }
    ],
    ['rejects', (): Promise<never> => Promise.reject(new Error('hook down'))]
  ])('does not fail a write when the audit hook %s', async (_label, audit) => {
    const hooks: WalletEventHooks = {
      granted: (): void => undefined,
      depleted: (): void => undefined,
      insufficient: (): void => undefined,
      audit
    }
    const store = new InMemoryWalletStore({ burnOrder: 'expiry' })
    const service = new WalletService(store, OPTIONS, hooks)
    const grant = await service.grant(REF, { ...GRANT, actor: 'alice' })
    await expect(service.adjust(REF, ADJUST)).resolves.toBeDefined()
    await expect(service.reconcile(REF, { actor: 'alice' })).resolves.toBeDefined()
    expect((await store.listEntries(REF)).entries.map((entry) => entry.id)).toContain(grant.id)
  })
})
