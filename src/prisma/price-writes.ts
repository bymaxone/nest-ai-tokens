/**
 * @fileoverview The two price writes of `PrismaAiTokensStore`, each one transaction under the per-tuple advisory lock: a new version that
 * closes the open one, and a seed that inserts only when the tuple has no row yet.
 * @layer prisma
 */

import type { NewPriceVersion, PriceVersion, ServiceTier } from '../shared'
import type { PriceUpsertDecision } from '../server'
import {
  firstOrThrow,
  insertPriceSql,
  mapPriceRow,
  priceLockKey,
  type PriceRow
} from './adapter-sql'
import { closeOpenPriceSql, existingPriceSql, priceHistorySql } from './ledger-statements'
import type { SqlClient } from './raw-client'
import { sql } from './sql'

/**
 * Save a new price version: under the tuple's lock, read its history, let `decide` choose the start, close the open row and insert the new one.
 *
 * @param prisma The client the transaction runs on.
 * @param input The price to save.
 * @param decide Chooses the effective start from the history read under the lock.
 * @returns The saved version.
 */
export async function upsertPriceWithin(
  prisma: SqlClient,
  input: NewPriceVersion,
  decide: PriceUpsertDecision
): Promise<PriceVersion> {
  const serviceTier: ServiceTier = input.serviceTier ?? 'standard'
  const key = priceLockKey(input.provider, input.model, input.operation, serviceTier)
  return await prisma.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key})::bigint)`)
    // Read after the lock, in the same transaction: a writer that held it has committed, so `decide` sees its rows.
    const history = await tx.query<PriceRow[]>(
      priceHistorySql(input.provider, input.model, input.operation, serviceTier)
    )
    const { effectiveFrom } = decide(history.map(mapPriceRow))
    await tx.execute(closeOpenPriceSql(input, serviceTier, effectiveFrom))
    const rows = await tx.query<PriceRow[]>(insertPriceSql(input, serviceTier, effectiveFrom))
    return mapPriceRow(firstOrThrow(rows))
  })
}

/**
 * Insert a price row only when its tuple has no row yet, in one transaction under the same lock as {@link upsertPriceWithin}.
 *
 * @param prisma The client the transaction runs on.
 * @param input The price to seed.
 * @returns Whether a row was inserted.
 */
export async function seedPriceWithin(prisma: SqlClient, input: NewPriceVersion): Promise<boolean> {
  const serviceTier: ServiceTier = input.serviceTier ?? 'standard'
  const effectiveFrom = input.effectiveFrom ?? new Date()
  const key = priceLockKey(input.provider, input.model, input.operation, serviceTier)
  return await prisma.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key})::bigint)`)
    const existing = await tx.query<{ id: string }[]>(existingPriceSql(input, serviceTier))
    if (existing.length > 0) return false
    await tx.query(insertPriceSql(input, serviceTier, effectiveFrom))
    return true
  })
}
