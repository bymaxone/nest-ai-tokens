/**
 * @fileoverview Runs each other tracked test file with a literal git call while GIT_DIR names a throwaway
 * repository, as a git hook would export it, and requires that repository's index, HEAD, refs and configuration
 * to stay as they were.
 * @layer scripts
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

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

// The caller's git variables are kept out of this file's own commands. NODE_TEST_CONTEXT is set by the runner of
// this file, and a child `node --test` that sees it reports to that runner instead of running.
const ENV = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !name.startsWith('GIT_') && name !== 'NODE_TEST_CONTEXT'
  )
)

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SELF = 'scripts/git-env-isolation.test.mjs'
const STARTS_GIT = /\b(?:spawn|exec|execFile)(?:Sync)?\(\s*['"`]git\b/
const JEST = join(ROOT, 'node_modules', 'jest', 'bin', 'jest.js')
// The default Jest configuration is asked first. Those that measure other tests are asked last: they list nearly
// every spec, under settings of their own.
const rank = (name) => {
  if (name.startsWith('jest.config.')) return 0
  return /\.(?:coverage|mutants|stryker)\./.test(name) ? 2 : 1
}
const CONFIGS = readdirSync(ROOT)
  .filter((name) => /^jest\.(?:[\w-]+\.)*config\.(?:ts|js|cjs|mjs|json)$/.test(name))
  .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
// The default of 1 MiB ends a run that logs more, which would read as a failure of the test file.
const MAX_OUTPUT = 64 * 1024 * 1024

const git = (cwd, ...args) =>
  execFileSync('git', args, { ...CHILD_LIMITS, cwd, env: ENV, encoding: 'utf8' })
// The scratch repository is made without the user's or the system's configuration: signing, hooks, templates or the
// ref format set there would change what its commit needs or what the snapshot below can see.
const PLAIN = { ...ENV, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' }
// Git reads the user's default ignore file even then, so that one is switched off by name.
const SETTINGS = ['-c', 'init.defaultRefFormat=files', '-c', `core.excludesFile=${devNull}`]
const plain = (cwd, ...args) =>
  execFileSync('git', [...SETTINGS, ...args], { ...CHILD_LIMITS, cwd, env: PLAIN })

const testFiles = git(ROOT, 'ls-files', '-z', '--', '*.test.mjs', '*.spec.ts', '*.e2e-spec.ts')
  .split('\0')
  .filter(
    (path) => path && path !== SELF && STARTS_GIT.test(readFileSync(join(ROOT, path), 'utf8'))
  )

/** A repository with one commit and one more file staged, so a rewritten index or a new commit shows. */
function otherRepository() {
  const root = mkdtempSync(join(tmpdir(), 'git-env-isolation-'))
  plain(root, 'init', '-q')
  writeFileSync(join(root, 'committed.txt'), 'committed\n')
  plain(root, 'add', 'committed.txt')
  plain(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base')
  writeFileSync(join(root, 'staged.txt'), 'staged\n')
  plain(root, 'add', 'staged.txt')
  return root
}

const state = (root) => ({
  // -v marks the entries flagged assume-unchanged or skip-worktree, which --stage alone does not show.
  index: git(root, 'ls-files', '-v', '--stage'),
  // for-each-ref does not list HEAD, which a test can move on its own.
  head: readFileSync(join(root, '.git', 'HEAD'), 'utf8'),
  refs: git(root, 'for-each-ref'),
  config: readFileSync(join(root, '.git', 'config'), 'utf8')
})

const listed = new Map()

/** The test files a configuration lists, as Jest itself reads it. */
function lists(config) {
  if (!listed.has(config)) {
    // --no-watchman: a crawl by watchman leaves .watchman-cookie-* files in the tree and wakes the daemon.
    const args = [
      '--experimental-vm-modules',
      JEST,
      '--no-watchman',
      '--config',
      config,
      '--listTests'
    ]
    const run = checked(
      spawnSync(process.execPath, args, {
        ...CHILD_LIMITS,
        cwd: ROOT,
        env: ENV,
        encoding: 'utf8',
        maxBuffer: MAX_OUTPUT
      })
    )
    assert.equal(run.status, 0, `Jest cannot list ${config}: ${run.stderr.slice(-4000)}`)
    listed.set(config, run.stdout.split('\n'))
  }
  return listed.get(config)
}

/** The command that runs one test file with its own runner, and for a spec the configuration that lists it. */
function command(path) {
  if (path.endsWith('.mjs')) return ['--test', path]
  const run = [
    '--experimental-vm-modules',
    JEST,
    '--no-watchman',
    '--coverage=false',
    '--runInBand'
  ]
  if (CONFIGS.length > 0) {
    const config = CONFIGS.find((name) => lists(name).includes(join(ROOT, path)))
    assert.ok(config, `no Jest configuration at the root lists ${path}`)
    run.push('--config', config)
  }
  return [...run, '--runTestsByPath', path]
}

describe('test files under a caller that exports GIT_DIR', () => {
  // A selector that matches nothing would leave the loop below empty and the file green.
  it('finds the test files that start git', () => {
    assert.ok(existsSync(join(ROOT, SELF)))
    assert.ok(testFiles.length > 0, 'no tracked test file was found to start git')
  })

  for (const path of testFiles) {
    // A hook exports GIT_DIR, and a test that inherits it commits into the repository being committed to.
    it(`${path} passes and leaves that repository untouched`, () => {
      const other = otherRepository()
      try {
        const before = state(other)
        const env = {
          ...ENV,
          GIT_DIR: join(other, '.git'),
          GIT_INDEX_FILE: join(other, '.git', 'index')
        }
        const run = checked(
          spawnSync(process.execPath, command(path), {
            ...CHILD_LIMITS,
            cwd: ROOT,
            env,
            encoding: 'utf8',
            maxBuffer: MAX_OUTPUT
          })
        )

        assert.deepEqual(state(other), before)
        assert.equal(run.status, 0, `${run.stdout}${run.stderr}`.slice(-4000))
      } finally {
        rmSync(other, { recursive: true, force: true })
      }
    })
  }
})
