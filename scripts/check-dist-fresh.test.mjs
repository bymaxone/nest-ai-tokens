/**
 * @fileoverview Tests of the stale-build guard: which files count as a source, how the oldest output is
 * compared with the newest source, and the command's exit status on a real directory, so the guard is held
 * by a test and not by a habit.
 * @layer scripts
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { judge, parseOptions, run } from './check-dist-fresh.mjs'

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

const SCRIPT = fileURLToPath(new URL('./check-dist-fresh.mjs', import.meta.url))
const roots = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A throwaway package whose files carry the given mtimes, in seconds (path to seconds). */
function pkg(files) {
  const root = mkdtempSync(join(tmpdir(), 'dist-fresh-'))
  roots.push(root)
  for (const [path, seconds] of Object.entries(files)) {
    mkdirSync(join(root, dirname(path)), { recursive: true })
    writeFileSync(join(root, path), 'x')
    utimesSync(join(root, path), seconds, seconds)
  }
  return root
}

const cli = (root, args = [], env = {}) =>
  checked(
    spawnSync(process.execPath, [SCRIPT, ...args], {
      ...CHILD_LIMITS,
      cwd: root,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...env }
    })
  )

describe('judge', () => {
  const at = (path, mtimeMs) => ({ path, mtimeMs })

  /** The ordinary fresh build must pass, or the guard would block every measurement. */
  it('passes when every output is newer than every source', () => {
    assert.equal(judge([at('src/a.ts', 1)], [at('dist/a.mjs', 2), at('dist/b.mjs', 3)]).ok, true)
  })

  /** One recently written file must not hide an older output left stale beside it. */
  it('fails on the OLDEST output, not the newest, and names both files', () => {
    const verdict = judge([at('src/a.ts', 5)], [at('dist/old.mjs', 2), at('dist/new.mjs', 9)])
    assert.equal(verdict.ok, false)
    assert.match(verdict.message, /dist\/old\.mjs is older than src\/a\.ts/)
  })

  /**
   * Equal times are not stale, so coarse timestamps raise no false failure,
   * while an empty output list is never taken as fresh.
   */
  it('treats an output with the same time as a source as fresh, and no output as a missing build', () => {
    assert.equal(judge([at('src/a.ts', 4)], [at('dist/a.mjs', 4)]).ok, true)
    assert.match(judge([at('src/a.ts', 1)], []).message, /no build output/)
  })

  /** With nothing to be older than, an existing build cannot be stale. */
  it('passes a package with no source at all', () => {
    assert.equal(judge([], [at('dist/a.mjs', 1)]).ok, true)
  })
})

describe('parseOptions', () => {
  /**
   * The defaults decide what is compared when a script passes no options;
   * given values replace them rather than add to them.
   */
  it('defaults to src, dist, tsup.config.ts and package.json, and repeats --src and --also', () => {
    assert.deepEqual(parseOptions([]), {
      src: ['src'],
      dist: 'dist',
      also: ['tsup.config.ts', 'package.json'],
      tarballOk: false
    })
    assert.deepEqual(parseOptions(['--src', 'a', '--src', 'b', '--also', 'x', '--dist', 'out']), {
      src: ['a', 'b'],
      dist: 'out',
      also: ['x'],
      tarballOk: false
    })
  })

  /** Taking the next argument as its value would swallow another option. */
  it('reads --tarball-ok as a flag that takes no value, in any position', () => {
    assert.equal(parseOptions(['--tarball-ok']).tarballOk, true)
    const options = parseOptions(['--src', 'a', '--tarball-ok', '--dist', 'out'])
    assert.deepEqual([options.src, options.dist, options.tarballOk], [['a'], 'out', true])
  })

  /** A typo or a missing value must stop the run, not leave it comparing the wrong paths. */
  it('refuses an unknown option and an option without a value', () => {
    assert.throws(() => parseOptions(['--nope', 'x']), /Unknown option/)
    assert.throws(() => parseOptions(['--src']), /--src needs a value/)
    assert.throws(() => parseOptions(['--dist', '--src']), /--dist needs a value/)
    assert.throws(() => parseOptions(['--src', undefined]), /--src needs a value/)
  })
})

describe('the command', () => {
  // A skipped run exits 0, so a spelling that does not run the script passes the gate.
  it('runs when its path goes through a symlink', () => {
    const root = pkg({ 'src/a.ts': 300, 'dist/a.mjs': 200 })
    symlinkSync(dirname(SCRIPT), join(root, 'linked'), 'dir')
    const result = checked(
      spawnSync(process.execPath, [join(root, 'linked', 'check-dist-fresh.mjs')], {
        ...CHILD_LIMITS,
        cwd: root,
        encoding: 'utf8'
      })
    )
    assert.equal(result.status, 1)
    assert.match(result.stderr, /dist\/a\.mjs is older than src\/a\.ts/)
  })

  /** Importing the functions must not run the check, which would print or set an exit status. */
  it('does not run when it is only imported', () => {
    const importer = `await import(${JSON.stringify(new URL('./check-dist-fresh.mjs', import.meta.url).href)})`
    const result = checked(
      spawnSync(process.execPath, ['--input-type=module', '-e', importer, 'no-such-file'], {
        ...CHILD_LIMITS,
        cwd: tmpdir(),
        encoding: 'utf8'
      })
    )
    assert.equal(result.status, 0)
    assert.equal(result.stdout + result.stderr, '')
  })

  /** The whole command, on real file times, accepts a fresh build. */
  it('passes a build newer than its sources', () => {
    const root = pkg({ 'src/a.ts': 100, 'tsup.config.ts': 100, 'dist/a.mjs': 200 })
    assert.equal(cli(root).status, 0)
  })

  /** A source edited in a nested directory after the build must be noticed and named. */
  it('fails a build older than a source, and names the files', () => {
    const root = pkg({ 'src/deep/a.ts': 300, 'dist/a.mjs': 200 })
    const result = cli(root)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /dist\/a\.mjs is older than src\/deep\/a\.ts/)
  })

  /** A config change alters the output without touching src, so it must count as a source. */
  it('fails a build older than tsup.config.ts, which shapes what is built', () => {
    const root = pkg({ 'src/a.ts': 100, 'tsup.config.ts': 300, 'dist/a.mjs': 200 })
    assert.equal(cli(root).status, 1)
  })

  /** A newer manifest means the build may bundle old dependencies, though src is untouched. */
  it('fails a build older than package.json, since a dependency bump changes the bundle', () => {
    const root = pkg({ 'src/a.ts': 100, 'package.json': 300, 'dist/a.mjs': 200 })
    const result = cli(root)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /dist\/a\.mjs is older than package\.json/)
  })

  /** Editing a test changes nothing the build emits, so it must not force a rebuild. */
  it('does not count a spec or a test file as a source', () => {
    const root = pkg({
      'src/a.ts': 100,
      'src/a.spec.ts': 900,
      'src/b.test.mjs': 900,
      'dist/a.mjs': 200
    })
    assert.equal(cli(root).status, 0)
  })

  /** Having nothing built must not pass, and the message has to say which command builds it. */
  it('fails a missing dist with the way to fix it', () => {
    const root = pkg({ 'src/a.ts': 100 })
    const result = cli(root)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /pnpm build/)
  })

  /**
   * A variable left in the environment must not switch off the check for a script
   * that reads dist/.
   */
  it('ignores PACKAGE_TARBALL without --tarball-ok, so a script that measures dist/ is still guarded', () => {
    const root = pkg({ 'src/a.ts': 300, 'dist/a.mjs': 200, 'x.tgz': 100 })
    assert.equal(cli(root, [], { PACKAGE_TARBALL: join(root, 'x.tgz') }).status, 1)
    assert.equal(cli(root, [], { PACKAGE_TARBALL: '/missing.tgz' }).status, 1)
  })

  /**
   * A script that measures the tarball is not blocked by a stale dist/ it never reads,
   * whether the path is absolute or relative to the package.
   */
  it('passes without comparing when --tarball-ok is given and PACKAGE_TARBALL names a file', () => {
    const root = pkg({ 'src/a.ts': 300, 'dist/a.mjs': 200, 'x.tgz': 100 })
    assert.equal(cli(root, ['--tarball-ok'], { PACKAGE_TARBALL: join(root, 'x.tgz') }).status, 0)
    assert.equal(cli(root, ['--tarball-ok'], { PACKAGE_TARBALL: 'x.tgz' }).status, 0)
  })

  /**
   * Skipping the comparison is only safe if there is a tarball file to measure,
   * even when dist/ is fresh.
   */
  it('fails with --tarball-ok when PACKAGE_TARBALL names a file that is not there, or a directory', () => {
    const root = pkg({ 'src/a.ts': 100, 'dist/a.mjs': 200 })
    const missing = cli(root, ['--tarball-ok'], { PACKAGE_TARBALL: '/missing.tgz' })
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /not a file/)
    assert.equal(cli(root, ['--tarball-ok'], { PACKAGE_TARBALL: join(root, 'dist') }).status, 1)
  })

  /** The flag alone is no exemption: with no tarball named, dist/ is what gets measured. */
  it('compares dist/ with --tarball-ok when PACKAGE_TARBALL is unset or empty', () => {
    const root = pkg({ 'src/a.ts': 300, 'dist/a.mjs': 200 })
    assert.equal(cli(root, ['--tarball-ok']).status, 1)
    assert.equal(cli(root, ['--tarball-ok'], { PACKAGE_TARBALL: '' }).status, 1)
  })

  /** A usage error stays distinct from a stale build, which exits 1. */
  it('exits 2 on a bad command line', () => {
    const root = pkg({ 'src/a.ts': 100, 'dist/a.mjs': 200 })
    assert.equal(cli(root, ['--src']).status, 2)
  })

  /**
   * A package with another layout is judged on its own directories, so a newer file
   * outside the chosen source directory does not count.
   */
  it('reads the directories it is given', () => {
    const root = pkg({ 'lib/a.ts': 300, 'out/a.js': 200, 'src/a.ts': 100 })
    assert.equal(cli(root, ['--src', 'lib', '--dist', 'out']).status, 1)
    assert.equal(cli(root, ['--src', 'src', '--dist', 'out']).status, 0)
  })

  /** `run` must reach the same status as the command, so callers can rely on it. */
  it('is callable as a function with the same verdict', () => {
    const root = pkg({ 'src/a.ts': 300, 'dist/a.mjs': 200 })
    assert.equal(run([], root, {}).status, 1)
  })
})
