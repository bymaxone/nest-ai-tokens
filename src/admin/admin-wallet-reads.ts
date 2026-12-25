/**
 * @fileoverview The wallet reads of the admin layer: the entries of one owner, the wallets of one tenant, the wallets of every tenant, and the
 * summary of one owner. Each read checks the module has wallets, checks its arguments, checks the store has the method it needs, and only then
 * reads. A read never writes, never creates a wallet, and never falls back to another store method when one is missing.
 * @layer admin
 */

import { ADMIN_MEMBERS } from './admin-members'
import { settled } from '@bymax-one/nest-ai-tokens'
import type { WalletRef } from '@bymax-one/nest-ai-tokens'
import { decodeCursor, encodeCursor, queryId } from './admin-cursor'
import {
  abortSignal,
  kinds,
  order,
  owner,
  pageLimit,
  readParams,
  ownerType,
  range,
  text
} from './admin-validation'
import { bounded, foreignRow, readNow, requireMethod, requireWallets } from './admin-reads-common'
import type { AdminReadContext, WalletReadContext } from './admin-reads-common'
import type { AdminPage, WalletEntryView, WalletOverviewView } from './admin-views.types'
import {
  entryAfter,
  entryPosition,
  entryView,
  overviewAfter,
  overviewPosition,
  overviewView
} from './admin-wallet-views'

function pageOf<R, V>(
  rows: readonly R[],
  limit: number,
  view: (row: R) => V,
  position: (row: R) => string[],
  id: string
): AdminPage<V> {
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  return {
    items: page.map(view),
    nextCursor: rows.length > limit && last !== undefined ? encodeCursor(id, position(last)) : null
  }
}

/**
 * One page of the entries of a wallet owner, newest first unless `order` says otherwise.
 *
 * @param context The context of the read.
 * @param given `tenantId`, `owner`, and optionally `kinds`, `from`, `to`, `order`, `limit`, `cursor` and `signal`.
 * @returns The page; an owner with no wallet gives an empty page, and no wallet is created.
 * @throws {AiTokensException} `AI_TOKENS_FEATURE_DISABLED`, `AI_TOKENS_INVALID_QUERY`, `AI_TOKENS_LIMIT_EXCEEDED`,
 * `AI_TOKENS_NOT_SUPPORTED` or `AI_TOKENS_STORE_UNAVAILABLE`.
 */
export async function listWalletEntries(
  context: AdminReadContext,
  given: unknown
): Promise<AdminPage<WalletEntryView>> {
  const wallets = requireWallets(context)
  const input = readParams(given, ADMIN_MEMBERS.walletEntries)
  const tenantId = text('tenantId', input.tenantId)
  const who = owner(input.owner)
  const filter = {
    kinds: kinds(input.kinds),
    ...range(input.from, input.to, context.bounds)
  }
  const direction = order(input.order)
  const limit = pageLimit(input.limit, context.bounds)
  const signal = abortSignal(input.signal)
  const id = queryId({ read: 'walletEntries', tenantId, owner: who, order: direction, ...filter })
  const after = input.cursor === undefined ? undefined : entryAfter(decodeCursor(input.cursor, id))
  const read = requireMethod(wallets.store, 'listEntriesAfter')
  const ref: WalletRef = { tenantId, ownerType: who.type, ownerId: who.id }
  const query = {
    ...(filter.kinds === undefined ? {} : { kinds: filter.kinds }),
    ...(filter.from === undefined ? {} : { from: filter.from }),
    ...(filter.to === undefined ? {} : { to: filter.to }),
    order: direction,
    limit: limit + 1,
    ...(after === undefined ? {} : { after })
  }
  const credits = wallets.credits
  return bounded(context, signal, async () =>
    pageOf(
      await settled(read(ref, query)),
      limit,
      (row) => entryView(row, credits),
      (row) => entryPosition(row.entry),
      id
    )
  )
}

/**
 * One page of the wallets of one tenant, ordered by owner type and owner id.
 *
 * @param context The context of the read.
 * @param given `tenantId`, and optionally `ownerType`, `limit`, `cursor` and `signal`.
 * @returns The page.
 * @throws {AiTokensException} As {@link listWalletEntries}.
 */
export async function listWallets(
  context: AdminReadContext,
  given: unknown
): Promise<AdminPage<WalletOverviewView>> {
  const wallets = requireWallets(context)
  const input = readParams(given, ADMIN_MEMBERS.wallets)
  const tenantId = text('tenantId', input.tenantId)
  return listOverviews(wallets, input, 'wallets', ownerType(input.ownerType), tenantId)
}

/**
 * One page of the wallets of every tenant. The one wallet read that names no tenant; it is a method of its own so that no route reaches it by
 * leaving a parameter out.
 *
 * @param context The context of the read.
 * @param given Optionally `ownerType`, `limit`, `cursor` and `signal`.
 * @returns The page, each wallet with its tenant.
 * @throws {AiTokensException} As {@link listWalletEntries}.
 */
export async function listWalletsAcrossTenants(
  context: AdminReadContext,
  given: unknown
): Promise<AdminPage<WalletOverviewView>> {
  const wallets = requireWallets(context)
  const input = readParams(given, ADMIN_MEMBERS.walletsAcrossTenants)
  return listOverviews(
    wallets,
    input,
    'walletsAcrossTenants',
    ownerType(input.ownerType),
    undefined
  )
}

async function listOverviews(
  context: WalletReadContext,
  input: Readonly<Record<string, unknown>>,
  read: string,
  kind: WalletRef['ownerType'] | undefined,
  tenantId: string | undefined
): Promise<AdminPage<WalletOverviewView>> {
  const limit = pageLimit(input.limit, context.bounds)
  const signal = abortSignal(input.signal)
  const id = queryId({ read, tenantId, ownerType: kind })
  const after =
    input.cursor === undefined ? undefined : overviewAfter(decodeCursor(input.cursor, id), tenantId)
  const fetch = requireMethod(context.store, 'listWallets')
  const query = {
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(kind === undefined ? {} : { ownerType: kind }),
    now: readNow(context),
    limit: limit + 1,
    ...(after === undefined ? {} : { after })
  }
  const credits = context.credits
  return bounded(context, signal, async () => {
    const rows = await settled(fetch(query))
    if (tenantId !== undefined && rows.some((row) => row.tenantId !== tenantId)) throw foreignRow()
    return pageOf(rows, limit, (row) => overviewView(row, credits), overviewPosition, id)
  })
}
