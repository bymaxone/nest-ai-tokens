/**
 * @fileoverview The views of the wallet reads, and the way a keyset position is written into a cursor and read back out of it. Money is
 * written by {@link nanoUsdText} and {@link creditsText} only; an instant is its ISO text.
 * @layer admin
 */

import type {
  WalletEntry,
  WalletEntryAfter,
  WalletEntryWithUsage,
  WalletOverviewAfter,
  WalletOverviewRow
} from '@bymax-one/nest-ai-tokens'
import { invalidCursor } from './admin-cursor'
import { isStorableInstant } from './admin-validation'
import { creditsText, nanoUsdText } from './admin-money'
import type { CreditFormat } from './admin-reads-common'
import type { WalletEntryView, WalletOverviewView } from './admin-views.types'

/** The key prefix of the adjustment a grant activation writes on its own. */
const ACTIVATION_KEY_PREFIX = 'activate:'

/** The largest `seq` a store holds: a signed 64-bit integer. */
const MAX_SEQ = 2n ** 63n - 1n

/** The text a null `seq` takes in a cursor. */
const NULL_SEQ = 'null'

function iso(value: Date | null | undefined): string | null {
  return value === null || value === undefined ? null : value.toISOString()
}

function optionalMoney(
  value: bigint | undefined,
  format: CreditFormat
): [string | null, string | null] {
  return value === undefined
    ? [null, null]
    : [nanoUsdText(value), creditsText(value, format.rate, format.decimals)]
}

/**
 * Whether the store, and not a caller, wrote an entry: an expiry, or the adjustment of a grant that fell due.
 *
 * @param entry The entry.
 * @returns `true` for a system-written entry. The key itself is never shown.
 */
export function isSystemGenerated(entry: WalletEntry): boolean {
  return (
    entry.type === 'expiry' ||
    (entry.type === 'adjustment' && entry.idempotencyKey.startsWith(ACTIVATION_KEY_PREFIX))
  )
}

/**
 * The view of an entry and its usage.
 *
 * @param row What the store returned.
 * @param format The credit figures.
 * @returns The view; the idempotency key and the wallet id are not part of it.
 */
export function entryView(row: WalletEntryWithUsage, format: CreditFormat): WalletEntryView {
  const { entry, usage } = row
  const [balanceNano, balanceCredits] = optionalMoney(entry.balanceAfterNanoUsd, format)
  return {
    id: entry.id,
    at: entry.createdAt.toISOString(),
    effectiveAt: entry.effectiveAt.toISOString(),
    kind: entry.type,
    isSystemGenerated: isSystemGenerated(entry),
    amountNanoUsd: nanoUsdText(entry.amountNanoUsd),
    amountCredits: creditsText(entry.amountNanoUsd, format.rate, format.decimals),
    balanceAfterNanoUsd: balanceNano,
    balanceAfterCredits: balanceCredits,
    description: entry.reason ?? null,
    expiresAt: iso(entry.expiresAt),
    refundsEntryId: entry.refundsEntryId ?? null,
    usage:
      usage === null
        ? null
        : {
            recordId: usage.recordId,
            feature: usage.feature,
            provider: usage.provider,
            model: usage.model,
            operation: usage.operation,
            totalTokens: usage.totalTokens
          }
  }
}

/**
 * The view of a wallet of a listing.
 *
 * @param row What the store returned.
 * @param format The credit figures.
 * @returns The view.
 */
export function overviewView(row: WalletOverviewRow, format: CreditFormat): WalletOverviewView {
  return {
    tenantId: row.tenantId,
    owner: { type: row.ownerType, id: row.ownerId },
    balanceNanoUsd: nanoUsdText(row.balanceNanoUsd),
    balanceCredits: creditsText(row.balanceNanoUsd, format.rate, format.decimals),
    heldNanoUsd: nanoUsdText(row.heldNanoUsd),
    heldCredits: creditsText(row.heldNanoUsd, format.rate, format.decimals),
    nextExpiresAt: iso(row.nextExpiresAt),
    lastMovementAt: iso(row.lastMovementAt),
    createdAt: row.createdAt.toISOString()
  }
}

/**
 * The position of an entry in the order `(seq, createdAt, id)`, as the values of a cursor.
 *
 * @param entry The last entry of a page.
 * @returns Three short strings.
 */
export function entryPosition(entry: WalletEntry): string[] {
  return [
    entry.seq === undefined ? NULL_SEQ : entry.seq.toString(),
    entry.createdAt.toISOString(),
    entry.id
  ]
}

/**
 * The position a cursor holds, as the values a keyset predicate compares.
 *
 * @param position The values of a decoded cursor.
 * @returns The position to resume after.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `cursor` when a value is not what {@link entryPosition} writes.
 */
export function entryAfter(position: readonly string[]): WalletEntryAfter {
  if (position.length !== 3) throw invalidCursor()
  const [seq, createdAt, id] = position as [string, string, string]
  const isSeq = seq === NULL_SEQ || (/^(0|[1-9]\d{0,18})$/.test(seq) && BigInt(seq) <= MAX_SEQ)
  const at = new Date(createdAt)
  if (!isSeq || !isStorableInstant(at.getTime()) || at.toISOString() !== createdAt)
    throw invalidCursor()
  return { seq: seq === NULL_SEQ ? null : BigInt(seq), createdAt: at, id }
}

/**
 * The position of a wallet in the order `(tenantId, ownerType, ownerId)`, as the values of a cursor.
 *
 * @param row The last wallet of a page.
 * @returns Three strings.
 */
export function overviewPosition(row: WalletOverviewRow): string[] {
  return [row.tenantId, row.ownerType, row.ownerId]
}

/**
 * The position a cursor of a wallet listing holds.
 *
 * @param position The values of a decoded cursor.
 * @param tenantId The tenant the read is limited to, or `undefined` for a read of every tenant.
 * @returns The key to resume after.
 * @throws {AiTokensException} `AI_TOKENS_INVALID_QUERY` naming `cursor` when it does not hold three values, or its tenant is not the one of the read.
 */
export function overviewAfter(
  position: readonly string[],
  tenantId: string | undefined
): WalletOverviewAfter {
  if (position.length !== 3) throw invalidCursor()
  const [after, ownerType, ownerId] = position as [string, string, string]
  if (tenantId !== undefined && after !== tenantId) throw invalidCursor()
  return { tenantId: after, ownerType, ownerId }
}
