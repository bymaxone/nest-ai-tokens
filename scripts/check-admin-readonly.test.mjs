/**
 * @fileoverview Tests of the admin read-only gate: which calls it reads as a write, which it lets through, and the command run on a
 * real git repository holding a deliberate violation.
 * @layer scripts
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { ACTION_WRITES, WRITES, checkText } from './check-admin-readonly.mjs'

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

/** The port interfaces whose every method is either a write the gate refuses or a read it lets through. */
const PORTS = {
  'budget-counter-store.interface.ts': ['IBudgetCounterStore'],
  'budget-store.interface.ts': ['IBudgetStore'],
  'content-store.interface.ts': ['IContentStore'],
  'event-sink.interface.ts': ['IEventSink'],
  'ledger-store.interface.ts': ['ILedgerStore'],
  'observability-tap.interface.ts': ['IObservabilityTap'],
  'pricing-store.interface.ts': ['IPricingStore'],
  'wallet-store.interface.ts': ['IWalletStore']
}

/** Methods of those ports that only read; anything else on a port must be in the gate's list of writers. */
const READS = new Set([
  'findBudgetById',
  'findMatching',
  'findStaleReferences',
  'getWindow',
  'listByTenant',
  'listPricesAt',
  'findByIdempotencyKey',
  'findById',
  'findByIdForTenant',
  'findEffectsOwed',
  'findEffectsOwedFor',
  'findExpiredHolds',
  'query',
  'sumCost',
  'summarize',
  'lastHash',
  'ping',
  'countActiveHolds',
  'resolveRate',
  'nextPriceFrom',
  'getPriceHistory',
  'listModels',
  'getWallet',
  'openGrants',
  'listEntries',
  'findDebitsBefore',
  'balanceAt',
  'balanceBreakdown',
  'listEntriesAfter',
  'listWallets',
  'heldFor',
  'list',
  'status',
  'estimateCost',
  'getStatus',
  'export',
  'getBalance',
  'getBalanceBreakdown',
  'getEntries',
  'verifyChain'
])

/** The method names a port interface declares. */
function portMethods(file, name) {
  const path = fileURLToPath(new URL(`../src/server/interfaces/${file}`, import.meta.url))
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
  const found = []
  source.forEachChild((node) => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === name) {
      for (const member of node.members)
        if (ts.isMethodSignature(member)) found.push(member.name.getText(source))
    }
  })
  return found
}

describe('every method of a store port is classified', () => {
  for (const [file, names] of Object.entries(PORTS)) {
    for (const name of names) {
      /** A port method in neither the writers nor the reads would let a write through unseen. */
      it(name, () => {
        const methods = portMethods(file, name)
        assert.notEqual(methods.length, 0)
        for (const method of methods) {
          assert.ok(
            WRITES.has(method) !== READS.has(method),
            `${name}.${method} is in neither or both lists`
          )
        }
      })
    }
  }
})

/** The public methods of every class of the service files: the writes an action reaches are these, not only the ports'. */
function serviceMethods() {
  const dir = fileURLToPath(new URL('../src/server/services/', import.meta.url))
  const found = []
  for (const file of readdirSync(dir).filter((name) => /\.service\.ts$/.test(name))) {
    const source = ts.createSourceFile(
      file,
      readFileSync(join(dir, file), 'utf8'),
      ts.ScriptTarget.Latest,
      true
    )
    source.forEachChild((node) => {
      if (!ts.isClassDeclaration(node) || node.name === undefined) return
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member)) continue
        const hidden = ts
          .getModifiers(member)
          ?.some(
            (m) =>
              m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword
          )
        if (!hidden) found.push(`${node.name.text}.${member.name.getText(source)}`)
      }
    })
  }
  return found
}

describe('every public method of a service is classified', () => {
  /** A service method in neither list would let an action-less read file write unseen, as `upsertPrice` once did. */
  it('is a writer or a read, never neither and never both', () => {
    const methods = serviceMethods()
    assert.ok(methods.length > 30, `only ${methods.length} service methods were found`)
    for (const full of methods) {
      const method = full.split('.')[1]
      assert.ok(WRITES.has(method) !== READS.has(method), `${full} is in neither or both lists`)
    }
  })
})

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

  /** A spec may call a writer to set up its fixture, and the actions directory may call the writes it is allowed. */
  it('skips specs and lets an action call an allowed write', () => {
    const root = repository({
      'src/admin/ok.ts': 'export const f = 1\n',
      'src/admin/ok.spec.ts': 'store.append(1)\n',
      'src/admin/actions/do.ts': 'wallet.grant(1)\nwallet.adjust(2)\n',
      'src/admin/actions/do.spec.ts': 'store.append(1)\n'
    })
    assert.equal(gate('--root', root).status, 0)
  })

  /** An action that calls a write off the list fails, whether it is a service method or a store port method. */
  it('fails an action that calls a write that is not allowed', () => {
    for (const call of ['wallet.debit(1)', 'store.append(1)', "wallet['refund'](1)"]) {
      const root = repository({
        'src/admin/ok.ts': 'export const f = 1\n',
        'src/admin/actions/bad.ts': `export const f = () => {\n  return ${call}\n}\n`
      })
      const result = gate('--root', root)
      assert.equal(result.status, 1, call)
      assert.match(
        result.stderr,
        /src\/admin\/actions\/bad\.ts:2 calls \w+\(\).*an action may call only grant, adjust, upsertBudget, removeBudget, rotateWindow, upsertPrice/,
        call
      )
    }
  })

  /** The allowed list is the two wallet writes, the three budget writes and the price write, and nothing else. */
  it('allows only the wallet, budget and price writes in an action', () => {
    assert.deepEqual([...ACTION_WRITES].sort(), [
      'adjust',
      'grant',
      'removeBudget',
      'rotateWindow',
      'upsertBudget',
      'upsertPrice'
    ])
    assert.deepEqual(
      checkText(
        'a.ts',
        'b.upsertBudget(1)\nb.removeBudget(1)\nb.rotateWindow(1)\nw.hold(1)\ns.upsert(1)',
        ACTION_WRITES
      ),
      [
        { line: 4, method: 'hold' },
        { line: 5, method: 'upsert' }
      ]
    )
    assert.deepEqual(checkText('a.ts', 'w.grant(1)\nw.adjust(1)\nw.hold(1)', ACTION_WRITES), [
      { line: 3, method: 'hold' }
    ])
  })

  /** The price write is refused in a read file and accepted under the actions directory. */
  it('refuses upsertPrice in a read file and accepts it in an action', () => {
    const read = repository({
      'src/admin/read.ts': 'export const f = () => {\n  return pricing.upsertPrice(1)\n}\n'
    })
    const refused = gate('--root', read)
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /src\/admin\/read\.ts:2 calls upsertPrice\(\)/)
    const action = repository({
      'src/admin/ok.ts': 'export const f = 1\n',
      'src/admin/actions/do.ts': 'pricing.upsertPrice(1)\n'
    })
    assert.equal(gate('--root', action).status, 0)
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
