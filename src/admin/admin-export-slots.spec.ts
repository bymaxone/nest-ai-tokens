/**
 * @fileoverview The bound on the exports one admin instance holds: a slot is taken before the first store read, given back on every way an
 * export can end, and an export that finds none is refused before it reads or records anything.
 * @layer test
 */

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type {
  IAiTokensStore,
  UsageSummary,
  WalletEntry,
  WalletEntryWithUsage
} from '@bymax-one/nest-ai-tokens'
import { makeFullStore } from '../../test/fakes/full-store'
import { destroyExportStreamsAfterEach } from '../../test/fakes/export-streams'
import { ExportSlots, holdSlot } from './admin-export-slots'
import { resolveAdminOptions } from './admin-options'
import type { AdminReadContext } from './admin-reads-common'
import { exportUsageSummary, exportWalletEntries } from './admin-exports'

destroyExportStreamsAfterEach()

/** One wallet entry. */
function entry(id: string): WalletEntryWithUsage {
  const base: WalletEntry = {
    id,
    walletId: 'w1',
    type: 'grant',
    amountNanoUsd: 5_000_000_000n,
    priority: 0,
    effectiveAt: new Date('2026-01-01T00:00:00.000Z'),
    idempotencyKey: `key-${id}`,
    createdAt: new Date('2026-01-02T00:00:00.000Z'),
    seq: 7n
  }
  return { entry: base, usage: null }
}

/** The usage group of a feature. */
function group(feature: string): UsageSummary {
  return {
    group: { feature },
    records: 1,
    totalTokens: 10,
    tokens: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      reasoning: 0,
      audioIn: 0,
      audioOut: 0,
      imageIn: 0,
      imageOut: 0
    },
    rawCostNanoUsd: 1n,
    surchargeNanoUsd: 0n,
    billedCostNanoUsd: 1n,
    cacheSavingsNanoUsd: 0n
  }
}

/** A store of `count` entries that answers a page after the position it is given. */
function store(count: number): { store: IAiTokensStore; read: jest.Mock } {
  const all = Array.from({ length: count }, (_, index) => entry(`e${String(index)}`))
  const read = jest.fn((_ref: unknown, query: { limit: number; after?: { id: string } }) => {
    const start =
      query.after === undefined ? 0 : all.findIndex((r) => r.entry.id === query.after?.id) + 1
    return Promise.resolve(all.slice(start, start + query.limit))
  })
  return {
    store: {
      ...makeFullStore(),
      listEntriesAfter: read,
      summarize: () => Promise.resolve([group('a')])
    },
    read
  }
}

/** One context for every call of a spec: the slots follow the options it holds, so the calls of one instance share it. */
function contextOf(
  made: IAiTokensStore,
  over: { maxConcurrentExports?: number; maxExportRows?: number; timeoutMs?: number } = {}
): AdminReadContext {
  return {
    store: made,
    wallets: {
      enabled: true,
      creditRateNanoUsd: 1_000_000n,
      overdraftNanoUsd: 0n,
      burnOrder: 'expiry'
    },
    bounds: resolveAdminOptions(
      { defaultPageSize: 2, maxPageSize: 2, maxConcurrentExports: 1, ...over },
      500
    )
  }
}

const WALLET = { tenantId: 't1', owner: { type: 'user', id: 'u1' } }
const USAGE = {
  tenantId: 't1',
  from: new Date('2026-01-01T00:00:00.000Z'),
  to: new Date('2026-02-01T00:00:00.000Z'),
  groupBy: ['feature']
}

/** The code a promise is refused with, or `undefined` when it is not; any other failure is rethrown. */
async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
  } catch (error) {
    if (!(error instanceof AiTokensException)) throw error
    return (error.getResponse() as { error: { code: string } }).error.code
  }
  return undefined
}

/** Reads a stream to its end. */
async function drain(stream: Readable): Promise<string> {
  let text = ''
  for await (const chunk of stream) text += String(chunk)
  return text
}

const audit = (): jest.Mock => jest.fn(() => Promise.resolve())

/** Whether a slot is free: an export that is not refused as busy, whatever else it does. */
async function isFree(context: AdminReadContext): Promise<boolean> {
  const code = await codeOf(
    exportWalletEntries(context, audit(), WALLET, 'csv', undefined).then(drain)
  )
  return code !== 'AI_TOKENS_EXPORT_BUSY'
}

describe('ExportSlots', () => {
  /** A slot is given back once, however often it is returned. */
  it('gives a slot back once', () => {
    const slots = new ExportSlots(1)
    const give = slots.take()
    give()
    give()
    const again = slots.take()
    expect(() => slots.take()).toThrow(AiTokensException)
    again()
    expect(() => slots.take()).not.toThrow()
  })
})

describe('the slots of an export', () => {
  /** With every slot taken a call is refused as busy, names the option, reads nothing and records nothing. */
  it('refuses an export when every slot is taken, before any store read or audit event', async () => {
    const { store: made, read } = store(3)
    const context = contextOf(made)
    const first = await exportWalletEntries(context, audit(), WALLET, 'csv', undefined)
    read.mockClear()
    const events = audit()
    const refused = exportWalletEntries(context, events, WALLET, 'csv', undefined)
    await expect(refused).rejects.toMatchObject({
      response: {
        error: { code: 'AI_TOKENS_EXPORT_BUSY', details: { argument: 'maxConcurrentExports' } }
      }
    })
    expect(read).not.toHaveBeenCalled()
    expect(events).not.toHaveBeenCalled()
    await expect(
      exportUsageSummary(context, events, USAGE, 'csv', undefined)
    ).rejects.toMatchObject({ response: { error: { code: 'AI_TOKENS_EXPORT_BUSY' } } })
    await drain(first)
    expect(await isFree(context)).toBe(true)
  })

  /** A call with a bad parameter is refused as that, and takes no slot. */
  it('takes no slot for a call a parameter check refuses', async () => {
    const context = contextOf(store(1).store)
    expect(
      await codeOf(exportWalletEntries(context, audit(), { tenantId: '' }, 'csv', undefined))
    ).toBe('AI_TOKENS_INVALID_QUERY')
    expect(await isFree(context)).toBe(true)
  })

  /** The slot comes back when the export fails before a stream: the store fails, the row ceiling, the audit hook refuses. */
  it.each([
    ['the store fails', 'store'],
    ['the row ceiling', 'ceiling'],
    ['the audit hook refuses', 'audit']
  ])('gives the slot back when %s', async (_name, how) => {
    const { store: made } = store(5)
    const failing: IAiTokensStore =
      how === 'store'
        ? { ...made, listEntriesAfter: () => Promise.reject(new Error('down')) }
        : made
    const context = contextOf(failing, how === 'ceiling' ? { maxExportRows: 3 } : {})
    const hook = how === 'audit' ? jest.fn(() => Promise.reject(new Error('refused'))) : audit()
    await expect(exportWalletEntries(context, hook, WALLET, 'csv', undefined)).rejects.toBeDefined()
    expect(await isFree(context)).toBe(true)
  })

  /** The slot comes back when the caller's signal aborts the read. */
  it('gives the slot back when the caller aborts', async () => {
    const { store: made } = store(5)
    const context = contextOf(made)
    const controller = new AbortController()
    controller.abort()
    await expect(
      exportWalletEntries(
        context,
        audit(),
        { ...WALLET, signal: controller.signal },
        'csv',
        undefined
      )
    ).rejects.toBeDefined()
    expect(await isFree(context)).toBe(true)
  })

  /** The slot comes back when the time limit stops the read. */
  it('gives the slot back when the time limit stops the read', async () => {
    const { store: made } = store(5)
    const slow: IAiTokensStore = { ...made, listEntriesAfter: () => new Promise(() => undefined) }
    const context = contextOf(slow, { timeoutMs: 20 })
    await expect(
      exportWalletEntries(context, audit(), WALLET, 'csv', undefined)
    ).rejects.toBeDefined()
    expect(await isFree({ ...context, store: made })).toBe(true)
  })

  /** The slot stays while the stream is open, and comes back when it ends. */
  it('holds the slot until the stream ends', async () => {
    const context = contextOf(store(3).store)
    const stream = await exportWalletEntries(context, audit(), WALLET, 'csv', undefined)
    expect(await codeOf(exportWalletEntries(context, audit(), WALLET, 'csv', undefined))).toBe(
      'AI_TOKENS_EXPORT_BUSY'
    )
    await drain(stream)
    expect(await isFree(context)).toBe(true)
  })

  /** A stream destroyed in the middle of a read gives its slot back. */
  it('gives the slot back when the stream is destroyed mid-read', async () => {
    const context = contextOf(store(5).store)
    const stream = await exportWalletEntries(context, audit(), WALLET, 'csv', undefined)
    for await (const _chunk of stream) {
      stream.destroy()
      break
    }
    await new Promise((resolve) => setImmediate(resolve))
    expect(await isFree(context)).toBe(true)
  })

  /** A stream whose consumer fails gives the slot back. */
  it('gives the slot back when the stream fails', async () => {
    const context = contextOf(store(5).store)
    const stream = await exportWalletEntries(context, audit(), WALLET, 'csv', undefined)
    await expect(
      pipeline(stream, async function* (source: AsyncIterable<unknown>) {
        for await (const _chunk of source) throw new Error('response closed')
        yield ''
      })
    ).rejects.toThrow('response closed')
    expect(await isFree(context)).toBe(true)
  })

  /** Two instances, two sets of options, two limits. */
  it('counts per admin instance', async () => {
    const { store: made } = store(3)
    const one = contextOf(made)
    const other = contextOf(made)
    const first = await exportWalletEntries(one, audit(), WALLET, 'csv', undefined)
    await expect(
      exportWalletEntries(other, audit(), WALLET, 'csv', undefined)
    ).resolves.toBeInstanceOf(Readable)
    await drain(first)
  })

  describe('a stream nobody reads', () => {
    /** After the time limit it is destroyed with no error, so no listener-less `error` takes the process down, and its slot returns. */
    it('is destroyed without an error after the time limit, and gives its slot back', async () => {
      const context = contextOf(store(3).store, { timeoutMs: 40 })
      const uncaught = jest.fn()
      process.on('uncaughtException', uncaught)
      const stream = await exportWalletEntries(context, audit(), WALLET, 'csv', undefined)
      expect(await codeOf(exportWalletEntries(context, audit(), WALLET, 'csv', undefined))).toBe(
        'AI_TOKENS_EXPORT_BUSY'
      )
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(stream.destroyed).toBe(true)
      await expect(drain(stream)).rejects.toMatchObject({ code: 'ERR_STREAM_PREMATURE_CLOSE' })
      expect(await isFree(context)).toBe(true)
      process.off('uncaughtException', uncaught)
      expect(uncaught).not.toHaveBeenCalled()
    })

    /** The limit of an unread stream ends at the first read; the limit between reads is the next describe's. */
    it('is not destroyed by the unread limit once it is read', async () => {
      const context = contextOf(store(3).store, { timeoutMs: 40 })
      const stream = await exportWalletEntries(context, audit(), WALLET, 'csv', undefined)
      const iterator = stream[Symbol.asyncIterator]()
      await iterator.next()
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(stream.destroyed).toBe(false)
      expect((await iterator.next()).done).toBe(false)
      stream.destroy()
    })
  })
})

/** A stream of `count` chunks, one every `everyMs`, never finished early. */
function slow(count: number, everyMs: number): Readable {
  return Readable.from(
    (async function* () {
      for (let index = 0; index < count; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, everyMs))
        yield `row ${String(index)}\n`
      }
    })(),
    { highWaterMark: 1 }
  )
}

/** Whether `slots` has a free slot, taking and giving it back. */
function hasFree(slots: ExportSlots): boolean {
  try {
    slots.take()()
    return true
  } catch {
    return false
  }
}

/** Waits until `isDone` is true, for at most `limitMs`. */
async function until(isDone: () => boolean, limitMs: number): Promise<void> {
  const end = Date.now() + limitMs
  while (!isDone() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10))
}

describe('a stream that stops being read', () => {
  /** A stream read once and then abandoned is destroyed without an error after the stall limit, and gives its slot back. */
  it('is destroyed without an error after the stall limit and gives its slot back', async () => {
    const slots = new ExportSlots(1)
    const stream = slow(50, 5)
    const uncaught = jest.fn()
    process.once('uncaughtException', uncaught)
    holdSlot(stream, slots.take(), 5_000, 60)
    const iterator = stream[Symbol.asyncIterator]()
    await iterator.next()
    expect(hasFree(slots)).toBe(false)
    await until(() => stream.destroyed, 1_000)
    await new Promise((resolve) => setImmediate(resolve))
    process.off('uncaughtException', uncaught)
    expect(stream.destroyed).toBe(true)
    expect(stream.errored).toBeNull()
    expect(hasFree(slots)).toBe(true)
    expect(uncaught).not.toHaveBeenCalled()
  })

  /** A stream that keeps being read is never cut, however long its total run is. */
  it('is not destroyed while it keeps being read past the limit in total', async () => {
    const slots = new ExportSlots(1)
    const stream = slow(14, 20)
    holdSlot(stream, slots.take(), 5_000, 100)
    const started = Date.now()
    let text = ''
    for await (const chunk of stream) text += String(chunk)
    expect(Date.now() - started).toBeGreaterThan(100)
    expect(text.split('\n')).toHaveLength(15)
    expect(hasFree(slots)).toBe(true)
  })

  /** A consumer that pauses longer than the limit between reads gets a premature close, never a file that looks complete. */
  it('rejects a consumer that pauses longer than the limit', async () => {
    const slots = new ExportSlots(1)
    const stream = slow(5, 1)
    holdSlot(stream, slots.take(), 5_000, 50)
    const iterator = stream[Symbol.asyncIterator]()
    await iterator.next()
    await until(() => stream.destroyed, 1_000)
    let code: unknown
    try {
      for (;;) if ((await iterator.next()).done === true) break
    } catch (error) {
      code = (error as { code?: string }).code
    }
    expect(code).toBe('ERR_STREAM_PREMATURE_CLOSE')
  })

  /** A host that writes with a bare `.pipe()` and loses its client leaves the source open; the stall limit gives the slot back. */
  it('gives the slot back when a client leaves a bare pipe', async () => {
    const slots = new ExportSlots(1)
    let source: Readable | undefined
    const server = createServer((_request, response) => {
      source = slow(10_000, 5)
      holdSlot(source, slots.take(), 5_000, 80)
      source.pipe(response)
    })
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve)
    })
    try {
      const { port } = server.address() as AddressInfo
      await new Promise<void>((resolve) => {
        const request = fetch(`http://127.0.0.1:${String(port)}/`).then(async (answer) => {
          const reader = answer.body?.getReader()
          await reader?.read()
          await reader?.cancel()
        })
        void request.then(() => {
          resolve()
        })
      })
      expect(hasFree(slots)).toBe(false)
      await until(() => hasFree(slots), 2_000)
      expect(hasFree(slots)).toBe(true)
      expect(source?.destroyed).toBe(true)
    } finally {
      source?.destroy()
      server.closeAllConnections()
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
      })
    }
  })
})

describe('the timers of a held stream', () => {
  /** The timers never keep the process alive, hold one timer for the whole life of the stream, and are cleared when the stream closes. */
  it("uses unref'd timers, re-arms one timer on each read and stops it on close", async () => {
    const created = jest.spyOn(globalThis, 'setTimeout')
    const cleared = jest.spyOn(globalThis, 'clearTimeout')
    try {
      const stream = Readable.from(['a\n', 'b\n', 'c\n'], { highWaterMark: 1 })
      const destroy = jest.spyOn(stream, 'destroy')
      holdSlot(stream, () => undefined, 5_000, 40)
      const iterator = stream[Symbol.asyncIterator]()
      await iterator.next()
      await iterator.next()
      await iterator.next()
      await iterator.next()
      await new Promise((resolve) => setImmediate(resolve))
      const timers = created.mock.results.map((result) => result.value as NodeJS.Timeout)
      expect(timers).toHaveLength(2)
      expect(timers.some((timer) => timer.hasRef())).toBe(false)
      expect(cleared).toHaveBeenCalledWith(timers[1])
      await new Promise((resolve) => setTimeout(resolve, 100))
      // The one call is the stream's own, at its end: a timer left running would make a second.
      expect(destroy).toHaveBeenCalledTimes(1)
    } finally {
      created.mockRestore()
      cleared.mockRestore()
    }
  })
})
