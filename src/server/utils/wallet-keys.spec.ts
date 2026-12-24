/**
 * @fileoverview Pins the wallet entry keys the store keeps for itself: the key of the entry that credits a
 * grant, and which caller keys are in that namespace.
 * @layer server
 */
import {
  ACTIVATION_KEY_PREFIX,
  ACTIVATION_REASON,
  EXPIRY_KEY_PREFIX,
  RESERVED_KEY_HELD_MESSAGE,
  RESERVED_KEY_HELD_REASON,
  RESERVED_KEY_REASON,
  activationKey,
  expiryKey,
  METERING_WALLET_KEY_PREFIXES,
  WALLET_CAPTURE_KEY_PREFIX,
  WALLET_HOLD_KEY_PREFIX,
  WALLET_HOLD_ROLLBACK_KEY_PREFIX,
  WALLET_RECORD_KEY_PREFIX,
  WALLET_RECORD_ROLLBACK_KEY_PREFIX,
  WALLET_RELEASE_KEY_PREFIX,
  WALLET_REVERSE_KEY_PREFIX,
  isMeteringWalletKey,
  isReservedWalletKey
} from './wallet-keys'

describe('metering wallet keys', () => {
  /** The strings are written out: a renamed or reworded constant is a change to the keys stored entries hold. */
  it('names the seven prefixes the metering path writes', () => {
    expect([
      WALLET_HOLD_KEY_PREFIX,
      WALLET_HOLD_ROLLBACK_KEY_PREFIX,
      WALLET_RECORD_KEY_PREFIX,
      WALLET_RECORD_ROLLBACK_KEY_PREFIX,
      WALLET_CAPTURE_KEY_PREFIX,
      WALLET_RELEASE_KEY_PREFIX,
      WALLET_REVERSE_KEY_PREFIX
    ]).toEqual([
      'hold:',
      'hold-rollback:',
      'record:',
      'record-rollback:',
      'capture:',
      'release:',
      'reverse:'
    ])
    expect([...METERING_WALLET_KEY_PREFIXES]).toEqual([
      'hold:',
      'hold-rollback:',
      'record:',
      'record-rollback:',
      'capture:',
      'release:',
      'reverse:'
    ])
  })

  /** A key that starts with one is metering's; one that holds the word later is not. */
  it.each([
    'hold:x',
    'hold-rollback:x',
    'record:x',
    'record-rollback:x',
    'capture:x',
    'release:x',
    'reverse:x',
    'hold:'
  ])('marks %s as a metering key', (key) => {
    expect(isMeteringWalletKey(key)).toBe(true)
  })

  it.each(['x-hold:1', 'holdx', 'my:record:1', 'Hold:1', 'release', 'activate:x', ''])(
    'does not mark %s as a metering key',
    (key) => {
      expect(isMeteringWalletKey(key)).toBe(false)
    }
  )

  /** The store's own predicate is a separate list: the SQL store must keep accepting the keys metering writes. */
  it.each(['hold:x', 'record:x', 'capture:x', 'release:x', 'reverse:x'])(
    'leaves %s outside the store reservation',
    (key) => {
      expect(isReservedWalletKey(key)).toBe(false)
    }
  )
})

describe('wallet keys', () => {
  /** The activation key is the prefix and the grant id, so the store can look it up from the grant alone. */
  it('builds the activation key from the prefix and the grant id', () => {
    expect(ACTIVATION_KEY_PREFIX).toBe('activate:')
    expect(activationKey('grant-1')).toBe('activate:grant-1')
  })

  /** The expiry key is the prefix and the grant id, the identity the sweep writes once per grant. */
  it('builds the expiry key from the prefix and the grant id', () => {
    expect(EXPIRY_KEY_PREFIX).toBe('expiry:')
    expect(expiryKey('grant-1')).toBe('expiry:grant-1')
  })

  /** Every key that starts with either prefix is reserved, including the bare prefix. */
  it.each([
    'activate:grant-1',
    'activate:',
    'activate:activate:x',
    'expiry:grant-1',
    'expiry:',
    'expiry:activate:x'
  ])('reserves the key %s', (key) => {
    expect(isReservedWalletKey(key)).toBe(true)
  })

  /** Only a key that starts with the prefix is reserved; similar keys belong to the caller. */
  it.each([
    'activate',
    'xactivate:grant-1',
    'xexpiry:grant-1',
    'expiry',
    'allowance:u1:2026-11',
    ' activate:grant-1',
    'Activate:grant-1',
    'Expiry:grant-1'
  ])('leaves the caller key %s alone', (key) => {
    expect(isReservedWalletKey(key)).toBe(false)
  })

  /** The refusal names both prefixes, so a caller can see which keys are the store's. */
  it('names the prefixes in the reason', () => {
    expect(RESERVED_KEY_REASON).toContain('"activate:"')
    expect(RESERVED_KEY_REASON).toContain('"expiry:"')
  })

  /**
   * The activation reason is part of the stored contract: the store recognises its own activation entry by it, and
   * the query that finds foreign rows matches on the same text, so the exact value is pinned.
   */
  it('pins the reason of the activation entry by value', () => {
    expect(ACTIVATION_REASON).toBe('grant activated')
  })

  /** The reason in the body of the refusal for a held key is fixed text with no identifier in it. */
  it('pins the reason of the held-key refusal by value', () => {
    expect(RESERVED_KEY_HELD_REASON).toBe(
      'a reserved wallet entry key is held by an entry the store did not write'
    )
  })

  /** The message of the body of the held-key refusal names the ledger, not the configuration, and carries no identifier. */
  it('pins the message of the held-key refusal by value', () => {
    expect(RESERVED_KEY_HELD_MESSAGE).toBe(
      'A reserved wallet entry is held by an entry the store did not write; see the logged cause for the wallet, the key and the grant.'
    )
  })
})
