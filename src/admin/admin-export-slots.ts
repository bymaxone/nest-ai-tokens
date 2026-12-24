/**
 * @fileoverview The bound on the exports one admin instance holds at once. An export keeps every row it read, as bytes, until its stream
 * ends, so what a process holds is the number of exports in flight times their size: a slot is taken before the first store read and
 * given back when the export fails, or when its stream ends, fails or is destroyed. A stream the host never reads, or stops reading, is
 * destroyed after a time limit, and gives its slot back.
 * @layer admin
 */

import { AiTokensException } from '@bymax-one/nest-ai-tokens'
import type { Readable } from 'node:stream'
import type { ResolvedAdminOptions } from './admin-options'

/** The exports in flight of one admin instance, a wallet export and a usage export alike. */
export class ExportSlots {
  private held = 0

  constructor(private readonly limit: number) {}

  /**
   * Takes a slot.
   *
   * @returns The function that gives it back; it gives it back once, however often it is called.
   * @throws {AiTokensException} `AI_TOKENS_EXPORT_BUSY` naming `maxConcurrentExports` when every slot is taken.
   */
  take(): () => void {
    if (this.held >= this.limit) {
      throw new AiTokensException('AI_TOKENS_EXPORT_BUSY', undefined, {
        argument: 'maxConcurrentExports'
      })
    }
    this.held += 1
    let isGivenBack = false
    return () => {
      if (isGivenBack) return
      isGivenBack = true
      this.held -= 1
    }
  }
}

/** The slots of each admin instance, by the resolved options it was built with: every instance resolves its own. */
const SLOTS = new WeakMap<ResolvedAdminOptions, ExportSlots>()

/**
 * The slots of the admin instance that has these options.
 *
 * @param bounds The resolved options of the instance.
 * @returns Its slots, made on first use with `maxConcurrentExports`.
 */
export function slotsOf(bounds: ResolvedAdminOptions): ExportSlots {
  const known = SLOTS.get(bounds)
  if (known !== undefined) return known
  const made = new ExportSlots(bounds.maxConcurrentExports)
  SLOTS.set(bounds, made)
  return made
}

/** How long a stream that was being read may go without a further read before it is destroyed. */
export const EXPORT_STALL_MS = 60_000

/**
 * Ties a slot to a stream. The slot comes back once, when the stream closes, which it does after its end, a failure and a destroy alike.
 * A stream is destroyed without an error when it goes too long without a read: `unreadMs` from its return to the first read, then
 * `stallMs` between one read and the next. A reader that comes late, or a host that drops the stream with a bare `.pipe()` when its client
 * leaves, thus gives the slot back, and a consumer that pauses longer than `stallMs` gets `ERR_STREAM_PREMATURE_CLOSE`. Over chunked
 * HTTP/1.1 and over HTTP/2 the cut file is detectably incomplete; an HTTP/1.0 response with no `Content-Length` ends like a complete one.
 * A consumer that keeps reading, however slowly, keeps its slot. One unref'd timer is re-armed on each read.
 *
 * @param stream The stream of the export.
 * @param release Gives the slot back.
 * @param unreadMs How long the stream may go unread.
 * @param stallMs How long a stream that has been read may go without a further read.
 */
export function holdSlot(
  stream: Readable,
  release: () => void,
  unreadMs: number,
  stallMs: number = EXPORT_STALL_MS
): void {
  const give = (): void => {
    stream.destroy()
  }
  let timer = setTimeout(give, unreadMs)
  timer.unref()
  let isRead = false
  const read = stream._read.bind(stream)
  stream._read = (size: number): void => {
    if (isRead) {
      timer.refresh()
    } else {
      isRead = true
      clearTimeout(timer)
      timer = setTimeout(give, stallMs)
      timer.unref()
    }
    read(size)
  }
  stream.once('close', () => {
    clearTimeout(timer)
    release()
  })
}
