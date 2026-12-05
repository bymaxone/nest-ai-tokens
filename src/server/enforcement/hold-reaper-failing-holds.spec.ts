/**
 * @fileoverview Holds that keep failing to be released must not hide the healthy ones behind them. A sweep reads the expired holds in
 * batches of 100, oldest first, and a store returns the same failing holds each time it is asked: the sweep names the ids that failed
 * to the store, drops them from a store that ignores the argument, and still ends within its bounds when every hold fails.
 * @layer server
 */

import { Logger } from '@nestjs/common'
import type { LedgerService } from '../services/ledger.service'
import type { MeteringService } from '../services/metering.service'
import { LOG_EVENTS } from '../utils/log-events'
import { HoldReaper } from './hold-reaper'

interface Row {
  id: string
  status: 'pending' | 'released'
}

/** A ledger over `count` expired holds, oldest first, of which the ids in `failing` throw when claimed; `honorsExclusion` says whether the store reads `excludeIds`. */
function ledgerOver(
  count: number,
  failing: (index: number) => boolean,
  honorsExclusion: boolean
): { ledger: LedgerService; scans: (readonly string[] | undefined)[]; rows: Row[] } {
  const rows: Row[] = Array.from({ length: count }, (_, index) => ({
    id: `h${index.toString()}`,
    status: 'pending'
  }))
  const bad = new Set(rows.filter((_, index) => failing(index)).map((row) => row.id))
  const scans: (readonly string[] | undefined)[] = []
  const ledger = {
    findExpiredHolds: (
      _cutoff: Date,
      limit: number,
      excludeIds?: readonly string[]
    ): Promise<Row[]> => {
      scans.push(excludeIds)
      const skip = honorsExclusion ? new Set(excludeIds ?? []) : new Set<string>()
      return Promise.resolve(
        rows.filter((row) => row.status === 'pending' && !skip.has(row.id)).slice(0, limit)
      )
    },
    transition: (id: string): Promise<Row | null> => {
      if (bad.has(id)) return Promise.reject(new Error('store error'))
      const row = rows.find((candidate) => candidate.id === id)
      if (row === undefined) return Promise.resolve(null)
      row.status = 'released'
      return Promise.resolve(row)
    },
    findEffectsOwed: (): Promise<never[]> => Promise.resolve([])
  } as unknown as LedgerService
  return { ledger, scans, rows }
}

const metering = {
  restoreReleasedHold: (): Promise<void> => Promise.resolve()
} as unknown as MeteringService

function reaperOver(ledger: LedgerService): HoldReaper {
  return new HoldReaper(ledger, metering, { holds: { ttlSeconds: 60, reaperIntervalSeconds: 1 } })
}

const failedLines = (spy: jest.SpyInstance): unknown[] =>
  spy.mock.calls
    .map(([entry]) => entry as { event: string })
    .filter((entry) => entry.event === LOG_EVENTS.reaperHoldFailed.event)

describe('HoldReaper with holds that keep failing', () => {
  let warn: jest.SpyInstance
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => {
    jest.restoreAllMocks()
  })

  /** Invariant: a full batch of failing holds cannot hide the healthy holds behind it; each failing hold is tried and warned once per sweep. */
  it('releases the healthy holds behind a full batch of failing ones, and tries each failing hold once', async () => {
    const { ledger, rows, scans } = ledgerOver(150, (index) => index < 100, true)
    await reaperOver(ledger).sweep()
    expect(rows.slice(100).every((row) => row.status === 'released')).toBe(true)
    expect(rows.slice(0, 100).every((row) => row.status === 'pending')).toBe(true)
    expect(failedLines(warn)).toHaveLength(100)
    expect(scans[0]).toBeUndefined()
    expect(scans[1]).toHaveLength(100)
  })

  /** Invariant: a custom store that ignores the exclusion degrades to a sweep that ends, without retrying the failed holds. */
  it('ends the sweep, with no hold tried twice, over a store that ignores the exclusion', async () => {
    const { ledger, rows, scans } = ledgerOver(150, (index) => index < 100, false)
    await reaperOver(ledger).sweep()
    expect(failedLines(warn)).toHaveLength(100)
    expect(rows.slice(100).every((row) => row.status === 'pending')).toBe(true)
    expect(scans).toHaveLength(2)
  })

  /** Invariant: a store that fails every hold ends the reclaiming after three batches in a row of which none moved. */
  it('stops after three batches in a row that moved nothing', async () => {
    const { ledger, scans } = ledgerOver(1000, () => true, true)
    await reaperOver(ledger).sweep()
    expect(scans).toHaveLength(3)
    expect(failedLines(warn)).toHaveLength(300)
  })

  /** Invariant: failing holds that fill three batches cannot hide the healthy holds behind them for good; the next sweep leaves them out and releases the healthy ones, and the sweep after that retries the failing ones. */
  it.each([300, 301])(
    'reaches a healthy hold behind %d failing ones on the next sweep, then retries the failing ones',
    async (failing) => {
      const { ledger, rows, scans } = ledgerOver(failing + 1, (index) => index < failing, true)
      const reaper = reaperOver(ledger)
      await reaper.sweep()
      expect(rows[failing]?.status).toBe('pending')
      expect(failedLines(warn)).toHaveLength(300)
      await reaper.sweep()
      expect(rows[failing]?.status).toBe('released')
      expect(scans.at(-1)).toHaveLength(300)
      const warned = failedLines(warn).length
      const before = scans.length
      await reaper.sweep()
      expect(scans[before]).toBeUndefined()
      expect(failedLines(warn).length).toBe(warned + 300)
    }
  )

  /** Invariant: the failed ids a stopped sweep hands on are bounded; past the bound the next sweep starts afresh. */
  it('does not hand on more failed ids than the bound', async () => {
    const { ledger, scans } = ledgerOver(100_000, () => true, true)
    const reaper = reaperOver(ledger)
    for (let sweep = 0; sweep < 40; sweep += 1) await reaper.sweep()
    expect(Math.max(...scans.map((ids) => ids?.length ?? 0))).toBeLessThanOrEqual(10_000 + 300)
  })

  /** Invariant: a sweep that stops with exactly as many failed ids as the bound hands all of them on; only a count past the bound starts the next sweep afresh. */
  it('hands on exactly the bound of failed ids and leaves none out of the next scan', async () => {
    const { ledger, scans } = ledgerOver(19_900, (index) => index < 10_000, true)
    const reaper = reaperOver(ledger)
    for (let sweep = 0; sweep < 34; sweep += 1) await reaper.sweep()
    const before = scans.length
    await reaper.sweep()
    expect(scans[before]).toHaveLength(10_000)
  })

  /** Invariant: a store that ignores the exclusion ends each sweep at once over the carried ids and retries them on the next, never within a tick. */
  it('ends each sweep over a store that ignores the exclusion, with 300 failing holds, and starts the next afresh', async () => {
    const { ledger, scans } = ledgerOver(300, () => true, false)
    const reaper = reaperOver(ledger)
    await reaper.sweep()
    await reaper.sweep()
    expect(scans).toHaveLength(4)
    expect(scans[2]).toBeUndefined()
  })
})
