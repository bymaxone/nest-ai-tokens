/**
 * @fileoverview Tests of the admin read-only gate: which calls it reads as a write, which it lets through, and the command run on a
 * real git repository holding a deliberate violation.
 * @layer scripts
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { WRITES, checkText } from './check-admin-readonly.mjs'

/** Limits on every child process; a hung one is killed outright. */
const CHILD_LIMITS = { timeout: 60_000, killSignal: 'SIGKILL' }
const SCRIPT = fileURLToPath(new URL('./check-admin-readonly.mjs', import.meta.url))
const roots = []

// A git hook exports GIT_DIR, GIT_INDEX_FILE and others; left set, the fixtures' git commands would act on that repository.
for (const name of Object.keys(process.env)) {
  if (name.startsWith('GIT_')) Reflect.deleteProperty(process.env, name)
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A temporary git repository holding the files, all tracked. */
function repository(files) {
  const root = mkdtempSync(join(tmpdir(), 'admin-readonly-'))
  roots.push(root)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, dirname(path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  execFileSync('git', ['init', '--quiet'], { ...CHILD_LIMITS, cwd: root })
  execFileSync('git', ['add', '--all'], { ...CHILD_LIMITS, cwd: root })
  return root
}

/** Run the gate with `args`. */
function gate(...args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    ...CHILD_LIMITS,
    encoding: 'utf8'
  })
  if (result.error) throw result.error
  return result
}

describe('a call the gate reads as a write', () => {
  for (const method of WRITES) {
    /** Every method of the list is refused when called on a member. */
    it(method, () => {
      assert.deepEqual(checkText('a.ts', `x.store.${method}(1)`), [{ line: 1, method }])
    })
  }

  /** A string-literal key is as visible as a dot. */
  it('through a string key', () => {
    assert.deepEqual(checkText('a.ts', "store['upsert'](1)"), [{ line: 1, method: 'upsert' }])
  })

  /** The line is the line of the call. */
  it('on its own line', () => {
    assert.deepEqual(checkText('a.ts', 'const a = 1\n\nawait wallet.debit(a)'), [
      { line: 3, method: 'debit' }
    ])
  })
})

describe('a call the gate lets through', () => {
  /** The reads of the ports, a method that only shares a name part, and a member that is read and not called. */
  it('reads and look-alikes', () => {
    assert.deepEqual(
      checkText('a.ts', 'store.getWallet(r); store.listEntries(r); store.recordCount(); x.append'),
      []
    )
  })

  /** A computed key is not a literal, so it is not read: the documented limit. */
  it('a computed key', () => {
    assert.deepEqual(checkText('a.ts', 'store[name](1)'), [])
  })
})

describe('the command', () => {
  /** A deliberate violation fails the run and names the file, the line and the method. */
  it('fails on a deliberate violation', () => {
    const root = repository({
      'src/admin/bad.ts': 'export const f = () => {\n  return store.appendEntry(1)\n}\n'
    })
    const result = gate('--root', root)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /src\/admin\/bad\.ts:2 calls appendEntry\(\)/)
  })

  /** A clean tree passes. */
  it('passes a read-only tree', () => {
    const root = repository({ 'src/admin/ok.ts': 'export const f = () => store.getWallet(1)\n' })
    const result = gate('--root', root)
    assert.equal(result.status, 0)
    assert.match(result.stdout, /1 admin source file/)
  })

  /** A spec may call a writer to set up its fixture, and the actions directory is where writes belong. */
  it('skips specs and the actions directory', () => {
    const root = repository({
      'src/admin/ok.ts': 'export const f = 1\n',
      'src/admin/ok.spec.ts': 'store.append(1)\n',
      'src/admin/actions/do.ts': 'wallet.grant(1)\n'
    })
    assert.equal(gate('--root', root).status, 0)
  })

  /** No admin source at all is the wrong directory, never a clean result. */
  it('refuses a tree with no admin source', () => {
    const root = repository({ 'src/other.ts': 'export const f = 1\n' })
    const result = gate('--root', root)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /No tracked source under src\/admin/)
  })

  /** A wrong argument list is a usage error. */
  it('prints usage for a bad argument', () => {
    const result = gate('--bogus')
    assert.equal(result.status, 2)
    assert.match(result.stderr, /Usage/)
  })
})
