/**
 * @fileoverview The dependency-free SHA-256 against published test vectors.
 * @layer shared
 */

import { createHash } from 'node:crypto'

import { sha256Hex } from './sha256'

describe('sha256Hex', () => {
  /** Known FIPS 180-4 test vector: the empty string. Guards the padding-only block path. */
  it('hashes the empty string to the canonical digest', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  })

  /** Known FIPS 180-4 test vector: "abc". Guards the single-block compression path. */
  it('hashes "abc" to the canonical digest', () => {
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    )
  })

  /** A 56+ byte input forces a second padded block, exercising the multi-block loop. */
  it('hashes a message that spans two blocks', () => {
    const input = 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'
    expect(sha256Hex(input)).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'
    )
  })

  /** Multi-byte UTF-8 must be encoded before hashing, not treated as code units. */
  it('hashes multi-byte UTF-8 content', () => {
    expect(sha256Hex('héllo·世界')).toHaveLength(64)
    expect(sha256Hex('héllo·世界')).toMatch(/^[0-9a-f]{64}$/)
  })

  /**
   * Every 32-bit step wraps modulo 2^32, so a word left negative or above 2^32 must still
   * hash exactly like the platform digest. The characters come from a fixed generator so a
   * failure replays; those above 0x7f encode to two bytes, so the encoded length varies.
   */
  it('matches the platform digest for every length from 0 to 200 characters', () => {
    let seed = 0x2545f491
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0
      return (seed >>> 24) & 0xff
    }
    for (let length = 0; length <= 200; length++) {
      const input = String.fromCharCode(...Array.from({ length }, next))
      expect(sha256Hex(input)).toBe(createHash('sha256').update(input, 'utf8').digest('hex'))
    }
  })

  /** An ASCII character is one byte, so these inputs cross every padding boundary of 0..200 bytes. */
  it('matches the platform digest for every length from 0 to 200 bytes of ASCII', () => {
    let seed = 0x1badb002
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0
      return (seed >>> 24) & 0x7f
    }
    for (let length = 0; length <= 200; length++) {
      const input = String.fromCharCode(...Array.from({ length }, next))
      expect(new TextEncoder().encode(input).length).toBe(length)
      expect(sha256Hex(input)).toBe(createHash('sha256').update(input, 'utf8').digest('hex'))
    }
  })

  /** Multi-byte input changes the encoded length, so it crosses different block boundaries. */
  it('matches the platform digest for multi-byte text of every length up to 80 characters', () => {
    for (let length = 0; length <= 80; length++) {
      const input = 'é世😀'.repeat(length).slice(0, length * 2)
      expect(sha256Hex(input)).toBe(createHash('sha256').update(input, 'utf8').digest('hex'))
    }
  })
})
