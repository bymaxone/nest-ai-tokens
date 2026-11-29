/**
 * @fileoverview Runs the scope step of the Prisma matrix workflow, as written there, against a scratch repository: which
 * changed paths make the matrix run. A path left out is a change the four cells never see, on a green check.
 * @layer tests
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { defined } from '../test/fakes/defined'

/** The caller's git variables name the caller's repository; the scratch one must be the only repository in reach. */
const ENV = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
)

/** The shell script of the step with id `scope`: the indented block under its `run: |`. */
function scopeScript(): string {
  const workflow = readFileSync(
    resolve(__dirname, '../.github/workflows/prisma-matrix.yml'),
    'utf8'
  )
  const step = workflow.slice(workflow.indexOf('- id: scope'))
  const body = /\n {8}run: \|\n((?: {10}.*\n|\n)+)/.exec(step)
  if (body === null) throw new Error('the scope step has no run block')
  return defined(body[1]).replace(/^ {10}/gm, '')
}

describe('Prisma matrix scope', () => {
  let repo: string

  const git = (...args: string[]): string =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
      {
        cwd: repo,
        env: ENV,
        encoding: 'utf8'
      }
    )

  /** The step's `run` output for a pull request that changes exactly `paths`. */
  function scopeOf(paths: string[], headRef = 'feat/x', event = 'pull_request'): string {
    git('checkout', '-q', '-B', 'head', 'base')
    for (const path of paths) {
      mkdirSync(join(repo, dirname(path)), { recursive: true })
      writeFileSync(join(repo, path), `${path}\n`)
    }
    git('add', '-A')
    git('commit', '-q', '--allow-empty', '-m', 'head')
    const output = join(repo, '.git', 'step-output')
    writeFileSync(output, '')
    execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', scopeScript()], {
      cwd: repo,
      env: { ...ENV, EVENT: event, BASE_REF: 'main', HEAD_REF: headRef, GITHUB_OUTPUT: output }
    })
    return readFileSync(output, 'utf8').trim()
  }

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'matrix-scope-'))
    git('init', '-q')
    git('commit', '-q', '--allow-empty', '-m', 'base')
    git('branch', '-f', 'base')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  })

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true })
  })

  /** The cells run their specs against the built entries, so a change to anything built or loaded can change them. */
  it.each([
    'src/server/services/metering.service.ts',
    'src/shared/pricing/cost.ts',
    'src/prices/model-prices.seed.ts',
    'src/redis/index.ts',
    'src/prisma/adapter-sql.ts',
    'src/prisma/migrations/0001/migration.sql',
    'test/e2e/harness.ts',
    'test/e2e/record-replay.e2e-spec.ts',
    'test/contracts/wallet-store.contract.ts',
    'test/ci-images/Dockerfile',
    'scripts/prisma-matrix.mjs',
    '.github/workflows/prisma-matrix.yml',
    'tsup.config.ts',
    'tsconfig.build.json',
    'tsconfig.json',
    'package.json',
    'pnpm-lock.yaml'
  ])('runs for a change to %s alone', (path) => {
    expect(scopeOf([path])).toBe('run=true')
  })

  /** A unit spec is neither built nor loaded by a cell; documentation and other workflows are not either. */
  it.each([
    'README.md',
    'docs/technical_specification.md',
    'src/server/services/metering.service.spec.ts',
    '.github/workflows/ci.yml',
    'scripts/check-file-length.mjs',
    'test/fakes/in-memory-wallet-store.ts'
  ])('does not run for a change to %s alone', (path) => {
    expect(scopeOf([path])).toBe('run=false')
  })

  /** One file that matters among files that do not is enough. */
  it('runs when one changed file of several matters', () => {
    expect(scopeOf(['README.md', 'src/a.spec.ts', 'src/server/index.ts'])).toBe('run=true')
  })

  /** A release and a run on demand do not depend on what changed. */
  it('runs for a release branch and on demand, whatever changed', () => {
    expect(scopeOf(['README.md'], 'chore/release-9.9.9')).toBe('run=true')
    expect(scopeOf(['README.md'], 'feat/x', 'workflow_dispatch')).toBe('run=true')
  })
})
