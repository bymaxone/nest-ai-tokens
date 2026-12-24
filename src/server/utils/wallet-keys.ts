/**
 * @fileoverview The wallet entry keys the store writes for itself. The entry that credits a grant that
 * was not due as it was appended carries the key `activate:<grantId>`, and the entry that removes an
 * expired grant's remainder carries `expiry:<grantId>`. The store takes the existence of the first as
 * proof that the grant was credited and writes the second once per grant, so a caller's entry may use
 * neither namespace: a caller entry holding the key would hide the credit, or stop the expiry from
 * leaving the balance. This module imports nothing from the server: the PostgreSQL entry point is
 * bundled on its own and takes the error class from the package root, so the class that refuses a key is
 * built by the store that calls this predicate. The same module names the keys the metering path writes in the
 * wallet (`hold:`, `record:`, `capture:`, `release:`, `reverse:` and the two rollback refunds), so a caller's entry
 * cannot take one: an operator entry under `release:<record id>` would make the release of that record conflict and
 * leave held money debited.
 * @layer server
 */

/** The prefix of the key of the entry that credits a grant that was not due as it was appended. */
export const ACTIVATION_KEY_PREFIX = 'activate:'

/** The prefix of the key of the entry that removes the remainder of an expired grant. */
export const EXPIRY_KEY_PREFIX = 'expiry:'

/** The prefix of the wallet debit a hold writes, followed by the hold's ledger key. */
export const WALLET_HOLD_KEY_PREFIX = 'hold:'

/** The prefix of the refund an inline rollback sends for a hold's debit, followed by the hold's ledger key. */
export const WALLET_HOLD_ROLLBACK_KEY_PREFIX = 'hold-rollback:'

/** The prefix of the wallet debit an enforced record writes, followed by the call key. */
export const WALLET_RECORD_KEY_PREFIX = 'record:'

/** The prefix of the refund an inline rollback sends for an enforced record's debit, followed by the call key. */
export const WALLET_RECORD_ROLLBACK_KEY_PREFIX = 'record-rollback:'

/** The prefix of the settlement a capture writes, followed by the record id. */
export const WALLET_CAPTURE_KEY_PREFIX = 'capture:'

/** The prefix of the refund a release sends, followed by the record id. */
export const WALLET_RELEASE_KEY_PREFIX = 'release:'

/** The prefix of the refund a reversal sends, followed by the record id. */
export const WALLET_REVERSE_KEY_PREFIX = 'reverse:'

/** Every prefix of a wallet entry key the metering path writes, which no caller's entry may use. */
export const METERING_WALLET_KEY_PREFIXES: readonly string[] = [
  WALLET_HOLD_KEY_PREFIX,
  WALLET_HOLD_ROLLBACK_KEY_PREFIX,
  WALLET_RECORD_KEY_PREFIX,
  WALLET_RECORD_ROLLBACK_KEY_PREFIX,
  WALLET_CAPTURE_KEY_PREFIX,
  WALLET_RELEASE_KEY_PREFIX,
  WALLET_REVERSE_KEY_PREFIX
]

/** Why a caller's entry key is refused. */
export const RESERVED_KEY_REASON = `wallet entry keys starting with "${ACTIVATION_KEY_PREFIX}" or "${EXPIRY_KEY_PREFIX}" are reserved`

/** The message of the body when a reserved key is held by an entry the store did not write: it names the wallet data, not the configuration. */
export const RESERVED_KEY_HELD_MESSAGE =
  'A reserved wallet entry is held by an entry the store did not write; see the logged cause for the wallet, the key and the grant.'

/** The reason of the entry that credits a grant that was not due as it was appended. */
export const ACTIVATION_REASON = 'grant activated'

/** Why a debit is refused when an entry the store did not write holds a key the store needs. */
export const RESERVED_KEY_HELD_REASON =
  'a reserved wallet entry key is held by an entry the store did not write'

/**
 * The key of the entry that credits a grant.
 *
 * @param grantId The id of the grant entry.
 * @returns The idempotency key of its activation entry.
 */
export function activationKey(grantId: string): string {
  return `${ACTIVATION_KEY_PREFIX}${grantId}`
}

/**
 * The key of the entry that expires a grant.
 *
 * @param grantId The id of the grant entry.
 * @returns The idempotency key of its expiry entry.
 */
export function expiryKey(grantId: string): string {
  return `${EXPIRY_KEY_PREFIX}${grantId}`
}

/**
 * Whether a caller's entry key is in the namespace the store writes for itself.
 *
 * @param idempotencyKey The key the caller chose for the entry.
 * @returns `true` when the key starts with the activation or the expiry prefix.
 */
export function isReservedWalletKey(idempotencyKey: string): boolean {
  return (
    idempotencyKey.startsWith(ACTIVATION_KEY_PREFIX) || idempotencyKey.startsWith(EXPIRY_KEY_PREFIX)
  )
}

/**
 * Whether an entry key is in the namespace the metering path writes in the wallet.
 *
 * @param idempotencyKey The key the caller chose for the entry.
 * @returns `true` when the key starts with one of {@link METERING_WALLET_KEY_PREFIXES}.
 */
export function isMeteringWalletKey(idempotencyKey: string): boolean {
  return METERING_WALLET_KEY_PREFIXES.some((prefix) => idempotencyKey.startsWith(prefix))
}
