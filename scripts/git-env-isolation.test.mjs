/**
 * @fileoverview Runs every tracked test file that starts git while GIT_DIR names a throwaway repository, as
 * a git hook would export it, and requires that repository's index, refs and configuration to stay as they were.
 * @layer scripts
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

// This file's own git commands must not reach the caller's repository either.
for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name]

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SELF = 'scripts/git-env-isolation.test.mjs'
const STARTS_GIT = /\b(?:spawn|exec|execFile)(?:Sync)?\(\s*['"`]git\b/

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' })

const testFiles = git(ROOT, 'ls-files', '-z', '--', '*.test.mjs', '*.spec.ts', '*.e2e-spec.ts')
  .split('\0')
  .filter(
    (path) => path && path !== SELF && STARTS_GIT.test(readFileSync(join(ROOT, path), 'utf8'))
  )

/** A repository with one commit and one more file staged, so a rewritten index or a new commit shows. */
function otherRepository() {
  const root = mkdtempSync(join(tmpdir(), 'git-env-isolation-'))
  git(root, 'init', '-q')
  writeFileSync(join(root, 'committed.txt'), 'committed\n')
  git(root, 'add', 'committed.txt')
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base')
  writeFileSync(join(root, 'staged.txt'), 'staged\n')
  git(root, 'add', 'staged.txt')
  return root
}

const state = (root) => ({
  index: git(root, 'ls-files', '--stage'),
  refs: git(root, 'for-each-ref'),
  config: readFileSync(join(root, '.git', 'config'), 'utf8')
})

/** The command that runs one test file with its own runner. */
function command(path) {
  if (path.endsWith('.mjs')) return ['--test', path]
  const jest = join(ROOT, 'node_modules', 'jest', 'bin', 'jest.js')
  return [
    '--experimental-vm-modules',
    jest,
    '--coverage=false',
    '--runInBand',
    '--runTestsByPath',
    path
  ]
}

describe('test files under a caller that exports GIT_DIR', () => {
  it('finds the test files that start git', () => {
    assert.ok(existsSync(join(ROOT, SELF)))
    assert.ok(testFiles.length > 0, 'no tracked test file was found to start git')
  })

  for (const path of testFiles) {
    it(`${path} passes and leaves that repository untouched`, () => {
      const other = otherRepository()
      try {
        const before = state(other)
        const env = {
          ...process.env,
          GIT_DIR: join(other, '.git'),
          GIT_INDEX_FILE: join(other, '.git', 'index')
        }
        // Set by the runner of this file; a child `node --test` that sees it reports to it instead of running.
        delete env.NODE_TEST_CONTEXT

        const run = spawnSync(process.execPath, command(path), { cwd: ROOT, env, encoding: 'utf8' })

        assert.deepEqual(state(other), before)
        assert.equal(run.status, 0, `${run.stdout}${run.stderr}`.slice(-4000))
      } finally {
        rmSync(other, { recursive: true, force: true })
      }
    })
  }
})
