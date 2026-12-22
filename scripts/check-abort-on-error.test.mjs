/**
 * @fileoverview Tests of the boot gate: which calls it reads as a boot, which option shapes it accepts, and the
 * command run on real git repositories.
 * @layer scripts
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkText } from './check-abort-on-error.mjs'

/**
 * Limits on every child process. A hung one is killed outright, since a child can ignore
 * SIGTERM. A synchronous call then fails with ETIMEDOUT; an asynchronous `spawn` closes with a null
 * code and the signal SIGKILL, and emits no error.
 */
const CHILD_LIMITS = { timeout: 60_000, killSignal: 'SIGKILL' }

/** A finished child run, or its error: a timeout fails the case by name, not as a bare status. */
function checked(result) {
  if (result.error) throw result.error
  return result
}

const SCRIPT = fileURLToPath(new URL('./check-abort-on-error.mjs', import.meta.url))
const roots = []

// A git hook exports GIT_DIR, GIT_INDEX_FILE and others. Left set, the fixtures' git commands would write to
// that repository instead of the temporary one.
for (const name of Object.keys(process.env)) {
  if (name.startsWith('GIT_')) Reflect.deleteProperty(process.env, name)
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const read = (text) => checkText('a.spec.ts', text)

/** A temporary git repository holding the files, all tracked. */
function repository(files) {
  const root = mkdtempSync(join(tmpdir(), 'abort-on-error-'))
  roots.push(root)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, dirname(path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  execFileSync('git', ['init', '--quiet'], { ...CHILD_LIMITS, cwd: root })
  execFileSync('git', ['add', '--all'], { ...CHILD_LIMITS, cwd: root })
  return root
}

const cli = (...args) =>
  checked(spawnSync(process.execPath, args, { ...CHILD_LIMITS, encoding: 'utf8' }))
const bare = 'await NestFactory.createApplicationContext(App, { logger: false })\n'
const off = 'await NestFactory.createApplicationContext(App, { abortOnError: false })\n'

describe('a call that turns the abort off', () => {
  const accepted = {
    'a constructed adapter':
      'NestFactory.create(App, new ExpressAdapter(), { abortOnError: false })',
    'an adapter from a call': 'NestFactory.create(App, makeAdapter(), { abortOnError: false })',
    'an awaited adapter':
      'await NestFactory.create(App, await makeAdapter(), { abortOnError: false })',
    'an adapter held on a member': 'NestFactory.create(App, this.adapter, { abortOnError: false })',
    'an adapter held in a list': 'NestFactory.create(App, adapters[0], { abortOnError: false })',

    'application context': off,
    'HTTP application, options second':
      'NestFactory.create(App, { logger: false, abortOnError: false })',
    'HTTP application with an adapter':
      'NestFactory.create<T>(App, new Adapter(), { abortOnError: false })',
    microservice: 'NestFactory.createMicroservice(App, { transport: 1, abortOnError: false })',
    'spread before the option': 'NestFactory.create(App, { ...options, abortOnError: false })',
    'quoted key and a typed literal':
      "NestFactory.create(App, { 'abortOnError': false } satisfies Options)",
    'parentheses and as const': 'NestFactory.create(App, ({ abortOnError: false as const }))'
  }
  for (const [name, text] of Object.entries(accepted)) {
    /**
     * Each row is a boot whose options visibly end with `abortOnError: false`.
     * Refusing any of these spellings would fail a spec that is already safe.
     */
    it(name, () => assert.deepEqual(read(text), { boots: 1, problems: [] }))
  }
})

describe('a call that does not show it', () => {
  const refused = {
    'no options': 'NestFactory.create(App)',
    'the option on a dynamic module alone':
      'NestFactory.create({ module: App, abortOnError: false })',
    'an adapter and no options': 'NestFactory.create(App, new Adapter())',
    'other options only': bare,
    'the option on': 'NestFactory.create(App, { abortOnError: true })',
    'a value that is not the literal': 'NestFactory.create(App, { abortOnError: flag })',
    shorthand: 'NestFactory.create(App, { abortOnError })',
    'options in a variable': 'NestFactory.create(App, options)',
    'spread after the option': 'NestFactory.create(App, { abortOnError: false, ...options })',
    'computed key after the option':
      'NestFactory.create(App, { abortOnError: false, [key]: true })',
    'set again to true': 'NestFactory.create(App, { abortOnError: false, abortOnError: true })',
    'spread arguments': 'NestFactory.create(...args)',
    'a spread among the arguments': 'NestFactory.create(...args, { abortOnError: false })',
    'the option on the adapter, not the options':
      'NestFactory.create(App, { abortOnError: false }, options)',
    'a destructuring assignment alias':
      "let Factory\n;({ NestFactory: Factory } = await import('@nestjs/core'))\nFactory.create(App)",
    'a third argument without an adapter':
      'NestFactory.create(App, undefined, { abortOnError: false })',
    'a third argument after a null': 'NestFactory.create(App, null, { abortOnError: false })',
    'a third argument after an object literal':
      'NestFactory.create(App, { logger: false }, { abortOnError: false })',
    'a fourth argument': 'NestFactory.create(App, adapter, options, { abortOnError: false })',
    'a third argument of an application context':
      'NestFactory.createApplicationContext(App, options, { abortOnError: false })',
    'a third argument of a microservice':
      'NestFactory.createMicroservice(App, options, { abortOnError: false })',
    'a number as the second argument': 'NestFactory.create(App, 42, { abortOnError: false })',
    'a string as the second argument': "NestFactory.create(App, 'x', { abortOnError: false })",
    'a boolean as the second argument': 'NestFactory.create(App, false, { abortOnError: false })',
    'void as the second argument': 'NestFactory.create(App, void 0, { abortOnError: false })',
    'an array as the second argument': 'NestFactory.create(App, [], { abortOnError: false })',
    'a wrapped object as the second argument':
      'NestFactory.create(App, ({}) as O, { abortOnError: false })',
    'a conditional second argument':
      'NestFactory.create(App, on ? adapter : undefined, { abortOnError: false })',
    'a nested assignment alias': 'let F\n;[{ NestFactory: F }] = mods\nF.create(App)',
    'a deep assignment alias': 'let F\n;({ core: { NestFactory: F } } = mods)\nF.create(App)',
    'a defaulted assignment alias': 'let F\n;({ NestFactory: F = x } = core)\nF.create(App)',
    'an awaited literal as the second argument':
      'NestFactory.create(App, await 1, { abortOnError: false })',
    'an import alias': "import { NestFactory as Factory } from '@nestjs/core'\nFactory.create(App)",
    'a destructuring alias':
      "const { NestFactory: Factory } = await import('@nestjs/core')\nFactory.create(App)",
    'through a namespace': 'core.NestFactory.create(App)',
    'element access': "NestFactory['create'](App)",
    'optional chaining': 'NestFactory?.create(App)'
  }
  for (const [name, text] of Object.entries(refused)) {
    /**
     * Each row is a boot whose text does not prove Nest receives `abortOnError: false`.
     * Passing one would let a failing provider exit the test worker instead of failing the test.
     */
    it(name, () => assert.equal(read(text).problems.length, 1))
  }

  /** A finding has to point at the call, counting the lines above it, so it can be fixed. */
  it('names the line and the method', () => {
    assert.deepEqual(read(`\n// boot\n${bare}`).problems, [
      { line: 3, method: 'createApplicationContext' }
    ])
  })
})

describe('text that is not a boot', () => {
  const ignored = {
    'a comment and a string': "// NestFactory.create(App)\nconst s = 'NestFactory.create(App)'",
    'another factory': 'ClientProxyFactory.create(options)',
    'another method': 'NestFactory.preview(App)',
    'a testing module': 'moduleRef.createNestApplication()',
    'a name held under a NestFactory key':
      'const fake = { NestFactory: Fake }\nFake.create(App)\nholder.value = { NestFactory: Fake }',
    'a type reference': 'type C = Parameters<typeof core.NestFactory.create>'
  }
  for (const [name, text] of Object.entries(ignored)) {
    /**
     * Each row only resembles a boot and calls none.
     * Counting it would fail a spec that has nothing to fix.
     */
    it(name, () => assert.deepEqual(read(text), { boots: 0, problems: [] }))
  }

  /** The grammar follows the extension: the wrong one can hide a boot and pass the spec. */
  it('a TSX spec is parsed as TSX', () => {
    // Read as TypeScript, the JSX text would open a comment that swallows the call.
    const text = 'const view = <p>/*</p>\nNestFactory.create(App)\n'
    assert.equal(checkText('a.spec.tsx', text).problems.length, 1)
  })
})

describe('the command', () => {
  /**
   * Safe specs under src/ and test/ pass, and the count shows what was really read:
   * the bare boot in a source file is not part of it.
   */
  it('passes and counts the boots', () => {
    const root = repository({
      'src/a.spec.ts': off,
      'test/e2e/b.e2e-spec.ts': off,
      'src/a.ts': bare
    })
    const result = cli(SCRIPT, '--root', root)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^2 boot call\(s\) in 2 spec file\(s\)/)
  })

  for (const path of ['src/a.spec.ts', 'src/deep/a.test.tsx', 'test/a.e2e-spec.ts']) {
    /**
     * Every spec naming and depth listed here is read, so an unsafe boot in it fails the command
     * and is reported with its file and line.
     */
    it(`fails on ${path} and names it`, () => {
      const result = cli(SCRIPT, '--root', repository({ [path]: bare }))
      assert.equal(result.status, 1)
      assert.ok(
        result.stderr.includes(`${path}:1 NestFactory.createApplicationContext`),
        result.stderr
      )
    })
  }

  /**
   * Only specs under src/ or test/ are judged; an unsafe boot anywhere else
   * must not fail the command.
   */
  it('reads no source, fixture or script outside the specs', () => {
    const files = {
      'src/a.spec.ts': off,
      'src/main.ts': bare,
      'test/fixtures/host.child.mjs': bare
    }
    assert.equal(cli(SCRIPT, '--root', repository({ ...files, 'apps/x.spec.ts': bare })).status, 0)
  })

  /**
   * Git still lists a file removed from the tree; reading it would crash the command
   * or report code that no longer exists.
   */
  it('skips a tracked spec that was deleted from the tree', () => {
    const root = repository({ 'src/a.spec.ts': off, 'src/b.spec.ts': bare })
    rmSync(join(root, 'src/b.spec.ts'))
    assert.equal(cli(SCRIPT, '--root', root).status, 0)
  })

  /** Finding nothing means a wrong root or an unread layout, which must not look like a pass. */
  it('fails when there is no spec to read', () => {
    const result = cli(SCRIPT, '--root', repository({ 'src/a.ts': off }))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /No tracked spec/)
  })

  /** A mistyped command line exits 2 instead of silently checking some other directory. */
  it('refuses an unknown or incomplete option', () => {
    for (const args of [['--base', 'main'], ['--root']]) {
      assert.equal(cli(SCRIPT, ...args).status, 2)
    }
  })

  /** If a linked path did not count as running the script, it would exit 0 and check nothing. */
  it('still runs through a linked directory', () => {
    const root = repository({ 'src/a.spec.ts': bare })
    const link = join(root, 'linked')
    symlinkSync(dirname(SCRIPT), link)
    // The linked copy resolves `typescript` from the real directory, as the script itself does.
    assert.equal(cli(join(link, 'check-abort-on-error.mjs'), '--root', root).status, 1)
  })
})
