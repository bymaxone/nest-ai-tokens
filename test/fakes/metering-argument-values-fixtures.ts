/**
 * @fileoverview Helpers shared by the metering argument-values specs: a bag of lists of a given size and the reason a refused read names.
 * @layer test
 */

import { AiTokensException } from '../../src/server/errors'

/** An object whose keys each hold a list of zeros of the given length. */
export const lists = (sizes: number[]): Record<string, unknown> =>
  Object.fromEntries(
    sizes.map((size, index) => [`l${String(index)}`, Array.from({ length: size }, () => 0)])
  )

/** The reason of the typed refusal `read` raises, or `undefined` when it returns. */
export function refusalOf(read: () => unknown): string | undefined {
  try {
    read()
  } catch (error) {
    if (!(error instanceof AiTokensException)) throw error
    return (error.getResponse() as { error: { details?: { reason?: string } } }).error.details
      ?.reason
  }
  return undefined
}
