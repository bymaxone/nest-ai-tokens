/**
 * @fileoverview Self-test for the verdicts of `mutate-const-tables.mjs`: each fixture command ends
 * the way a test runner does, and the test pins the verdict the script gives it.
 * @layer scripts
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { basename, delimiter, dirname, join, resolve } from 'node:path'

/** Limits on every child process this file starts: a test that hangs must not hold the job. */
const CHILD_LIMITS = { timeout: 60_000, killSignal: 'SIGKILL' }

// Long enough for a slow runner to start a fixture; only the rows that hang wait for it.
const LIMIT_MS = 5000
process.env.CONST_TABLES_TIMEOUT_MS = String(LIMIT_MS)

// A git hook exports GIT_DIR and others, and a fixture's git command would then write to that repository.
const ENV = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
)

const target = process.env.CONST_TABLES_SCRIPT
  ? pathToFileURL(resolve(process.env.CONST_TABLES_SCRIPT)).href
  : new URL('./mutate-const-tables.mjs', import.meta.url).href
const { judge } = await import(target)

/** The script under test: the copy `CONST_TABLES_SCRIPT` names, or the one beside this file. */
const SCRIPT = process.env.CONST_TABLES_SCRIPT
  ? resolve(process.env.CONST_TABLES_SCRIPT)
  : fileURLToPath(new URL('./mutate-const-tables.mjs', import.meta.url))

/** Runs node on `args` under CHILD_LIMITS, and fails when the run itself hung past them. */
function runNode(args, env = ENV) {
  const run = spawnSync(process.execPath, args, { ...CHILD_LIMITS, encoding: 'utf8', env })
  assert.equal(run.error, undefined, 'the script did not end within its limit')
  return run
}

/** A command that prints `text` to stderr, then exits with `code` or dies from `signal`. */
const fixture = (text, { code = 0, signal = null } = {}) => [
  process.execPath,
  '-e',
  `process.stderr.write(${JSON.stringify(text)}); ${signal ? `process.kill(process.pid, '${signal}')` : `process.exitCode = ${code}`}`,
  '--'
]

const verdict = (command) => judge(process.cwd(), command, 'src/x.ts')

// Scenario: a failed assertion in the command. Rule: a mutant a test fails on is killed.
test('a failed assertion is killed', async () => {
  const out =
    '● table › pins it\n  expect(received).toStrictEqual(expected)\nTests:       1 failed, 3 passed, 4 total\n'
  assert.equal(await verdict(fixture(out, { code: 1 })), 'killed')
})

// Scenario: the command passes on a mutant. Rule: a passing run means no test pins the entry, so it survived.
test('a green run survived', async () => {
  assert.equal(await verdict(fixture('Tests:       4 passed, 4 total\n')), 'survived')
})

// Scenario: the suite fails to load. Rule: a load failure is not a kill and is reported for a hand check.
test('a suite that failed to run is a load failure, not a kill', async () => {
  const out = '● Test suite failed to run\n  TypeError: x is undefined\nTests:       0 total\n'
  assert.equal(await verdict(fixture(out, { code: 1 })), 'load-failure')
})

// Scenario: the first byte of a crash marker arrives in one chunk and the rest in the next. Rule: output is decoded across chunks, so the marker is still read.
test('a crash line whose first character arrives in two chunks is still read', async () => {
  // The pause lets the first byte of the three-byte marker arrive on its own.
  const text = '● Test suite failed to run\n\nTests:       1 failed, 1 total\n'
  const script = `
    const bytes = Buffer.from(${JSON.stringify(text)})
    process.stderr.write(bytes.subarray(0, 1))
    setTimeout(() => { process.stderr.write(bytes.subarray(1)); process.exitCode = 1 }, 300)
  `
  assert.equal(await verdict([process.execPath, '-e', script, '--']), 'crash')
})

// Scenario: the command dies from a signal. Rule: a death is crash-only, never a kill.
test('a run killed by a signal is crash-only', async () => {
  assert.equal(await verdict(fixture('', { signal: 'SIGKILL' })), 'crash')
})

// Scenario: the command fails with no test summary. Rule: a failure that names no failed test is crash-only.
test('a failure with no test summary is crash-only', async () => {
  assert.equal(
    await verdict(fixture('Jest worker encountered 4 child process exceptions\n', { code: 1 })),
    'crash'
  )
  assert.equal(await verdict(fixture('', { code: 1 })), 'crash')
})

// Scenario: the command hangs and a child holds its output open. Rule: the run limit stops it and the verdict is a timeout.
test('a command that hangs, with a child that holds the output open, is stopped and is a timeout', async () => {
  const hang = ['sh', '-c', 'sleep 600 & wait', '--']
  const started = Date.now()
  assert.equal(await verdict(hang), 'timeout')
  assert.ok(Date.now() - started < 3 * LIMIT_MS)
})

// Scenario: a jest command crashes, then fails in band. Rule: every run gets --forceExit and the in-band rerun drops the worker count.
test('every run gets --forceExit, and the in-band rerun drops the worker count', async () => {
  // A run without --forceExit passes, so either run missing it ends as 'survived'. With it, the
  // first run crashes and the rerun fails an assertion only when the worker count is gone.
  const script = `
    const args = process.argv.slice(1)
    if (!args.includes('--forceExit')) {
      process.exitCode = 0
    } else if (!args.includes('--runInBand')) {
      process.exitCode = 1
    } else {
      const ok = !args.some((a) => a.startsWith('--maxWorkers') || a === '1')
      process.stderr.write(ok ? 'Tests:       1 failed, 1 total\\n' : '')
      process.exitCode = 1
    }
  `
  const command = [process.execPath, '-e', script, '--', 'jest', '--maxWorkers', '1']
  assert.equal(await verdict(command), 'killed-after-rerun')
})

// Scenario: a failed test whose name mentions a crash. Rule: a crash word in a test's own report does not turn a kill into a crash.
test('a failed assertion that only mentions a crash word is still a kill', async () => {
  const output = [
    '  ● spawner › reports a SIGSEGV of the child process',
    '    Expected: "Jest worker encountered out of memory"',
    'Tests:       1 failed, 3 passed, 4 total',
    ''
  ].join('\n')
  assert.equal(await verdict(fixture(output, { code: 1 })), 'killed')
})

// Scenario: a runner death is printed beside a failed test. Rule: a runner death is crash-only even when a test also failed.
test('a runner death beside a failed test is crash-only', async () => {
  for (const death of [
    '    Jest worker encountered 4 child process exceptions, exceeding retry limit',
    '    A jest worker process (pid=7) was terminated by another process: signal=SIGSEGV',
    'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory'
  ]) {
    const output = `${death}\nTests:       1 failed, 1 total\n`
    assert.equal(await verdict(fixture(output, { code: 1 })), 'crash', death)
  }
})

// Scenario: a failed test's code frame quotes a crash line. Rule: the report of a failed test is not searched for crash markers.
test('the report of a failed test is not searched for crash markers', async () => {
  const output = [
    '  ● spawner › names the child process',
    '',
    '    Jest worker encountered 4 child process exceptions, exceeding retry limit',
    '',
    '      > 3 |   throw new Error("Test suite failed to run")',
    '',
    'Tests:       1 failed, 3 passed, 4 total',
    ''
  ].join('\n')
  assert.equal(await verdict(fixture(output, { code: 1 })), 'killed')
})

// Scenario: the summary carries colour codes. Rule: a coloured summary is read like a plain one.
test('a coloured summary is read like a plain one', async () => {
  const out = 'Tests:       \u001b[1m\u001b[31m1 failed\u001b[39m\u001b[22m, 1 total\n'
  assert.equal(await verdict(fixture(out, { code: 1 })), 'killed')
})

/**
 * Runs `command` through the script's `judge` with a runner that records the arguments of every
 * run it gets and ends without a test summary, which is a crash the script reruns when it can.
 * Returns the verdict and one argument list per run.
 */
async function runsOf(makeCommand) {
  const dir = mkdtempSync(join(tmpdir(), 'const-tables-runs-'))
  const log = join(dir, 'runs.log')
  const script = `require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(1)) + '\\n'); process.exitCode = 1`
  try {
    const result = await verdict(makeCommand(script, dir))
    const lines = readFileSync(log, 'utf8').trim().split('\n')
    return { result, runs: lines.map((line) => JSON.parse(line)) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The ways a jest command is spelled: a bare name, a path to its binary or script, node on it. */
const JEST_FORMS = {
  'a bare jest after a package manager': (script) => [
    process.execPath,
    '-e',
    script,
    '--',
    'exec',
    'jest',
    '--coverage=false'
  ],
  'a path to bin/jest': (script) => [
    process.execPath,
    '-e',
    script,
    '--',
    'node_modules/jest/bin/jest',
    '--coverage=false'
  ],
  'a path to jest.js': (script) => [
    process.execPath,
    '-e',
    script,
    '--',
    '/repo/node_modules/jest/bin/jest.js'
  ],
  'node running a jest.js file': (script, dir) => {
    writeFileSync(join(dir, 'jest.js'), script)
    return [process.execPath, join(dir, 'jest.js'), '--coverage=false']
  }
}

for (const [form, makeCommand] of Object.entries(JEST_FORMS)) {
  // Scenario: jest is spelled in one of the supported ways. Rule: each spelling gets --forceExit and an in-band rerun.
  test(`${form} gets --forceExit, and its rerun runs in band`, async () => {
    const { result, runs } = await runsOf(makeCommand)
    assert.equal(result, 'crash')
    assert.equal(runs.length, 2)
    assert.ok(runs[0].includes('--forceExit') && !runs[0].includes('--runInBand'), String(runs[0]))
    assert.ok(runs[1].includes('--forceExit') && runs[1].includes('--runInBand'), String(runs[1]))
  })
}

// Scenario: the command is not jest. Rule: it runs as given, once, with no --forceExit and no --runInBand.
test('a command that is not jest runs as given: no --forceExit, no --runInBand, no rerun', async () => {
  const forms = [
    (script) => [process.execPath, '-e', script, '--'],
    (script) => [process.execPath, '-e', script, '--', 'vitest', 'run'],
    (script) => [process.execPath, '-e', script, '--', 'node_modules/.bin/jester', 'jest-circus']
  ]
  for (const makeCommand of forms) {
    const { result, runs } = await runsOf(makeCommand)
    assert.equal(result, 'crash')
    assert.equal(runs.length, 1, 'a command that cannot run in band is not run twice')
    assert.ok(!runs[0].includes('--forceExit') && !runs[0].includes('--runInBand'), String(runs[0]))
  }
})

/**
 * Runs `pnpm <tail>` through `judge` in a repository whose package.json holds `scripts`, with a
 * `pnpm` on the PATH that records its arguments and ends without a test summary. Returns the
 * verdict and one argument list per run.
 */
async function pnpmRuns(scripts, tail) {
  const root = mkdtempSync(join(tmpdir(), 'const-tables-pnpm-'))
  const log = join(root, 'runs.log')
  mkdirSync(join(root, 'bin'))
  writeFileSync(
    join(root, 'bin', 'pnpm'),
    `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n')\nprocess.exitCode = 1\n`,
    { mode: 0o755 }
  )
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts }))
  const path = process.env.PATH
  process.env.PATH = `${join(root, 'bin')}:${path}`
  try {
    const result = await judge(root, ['pnpm', ...tail], 'src/x.ts')
    const runs = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    return { result, runs }
  } finally {
    process.env.PATH = path
    rmSync(root, { recursive: true, force: true })
  }
}

// Scenario: a pnpm script that starts jest, with and without `run`. Rule: it is a jest command, so it gets --forceExit and an in-band rerun.
test('a pnpm script that starts jest is a jest command, with and without `run`', async () => {
  for (const [scripts, tail] of [
    [{ test: 'node node_modules/jest/bin/jest.js --ci' }, ['test', '--config', 'x.ts']],
    [{ test: 'NODE_OPTIONS=--x jest' }, ['run', 'test']]
  ]) {
    const { result, runs } = await pnpmRuns(scripts, tail)
    assert.equal(result, 'crash')
    assert.equal(runs.length, 2, JSON.stringify(tail))
    assert.ok(runs[0].includes('--forceExit') && !runs[0].includes('--runInBand'), String(runs[0]))
    assert.ok(runs[1].includes('--forceExit') && runs[1].includes('--runInBand'), String(runs[1]))
  }
})

// Scenario: a pnpm script is given a worker count after its name. Rule: the in-band rerun drops it and keeps the other arguments.
test('the rerun of a pnpm script drops the worker count that follows the script name', async () => {
  const { runs } = await pnpmRuns({ test: 'jest' }, ['test', '--maxWorkers=2', '--ci'])
  assert.equal(runs.length, 2)
  assert.ok(runs[1].includes('--runInBand'), String(runs[1]))
  assert.ok(!runs[1].some((a) => a.startsWith('--maxWorkers')), String(runs[1]))
  assert.ok(runs[1].includes('--ci'), 'the other arguments after the name stay')
})

// Scenario: a pnpm script that is not jest, or is missing. Rule: it is not a jest command and runs once as given.
test('a pnpm script that does not start jest, or that does not exist, is not a jest command', async () => {
  for (const [scripts, tail] of [
    [{ test: 'vitest run --config jest.mutants.config.ts' }, ['test']],
    [{ test: 'jest' }, ['missing']],
    [{ test: 'jest' }, ['--version']]
  ]) {
    const { result, runs } = await pnpmRuns(scripts, tail)
    assert.equal(result, 'crash')
    assert.equal(runs.length, 1, JSON.stringify(tail))
    assert.ok(!runs[0].includes('--forceExit') && !runs[0].includes('--runInBand'), String(runs[0]))
  }
})

// Scenario: a detached descendant keeps the output open and the command never ends. Rule: the limit holds and the verdict is a timeout.
test('a detached descendant that keeps the output open does not extend the limit', async () => {
  const script = `
    const { spawn } = require('node:child_process')
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'], {
      detached: true,
      stdio: ['ignore', 'inherit', 'inherit']
    }).unref()
    setTimeout(() => {}, 600000)
  `
  const started = Date.now()
  const command = [process.execPath, '-e', script, '--', '--runInBand']
  assert.equal(await verdict(command), 'timeout')
  assert.ok(Date.now() - started < 2 * LIMIT_MS)
})

// Scenario: the command exits while a detached descendant holds the output. Rule: the verdict is read from what the command said, within the limit.
test('a command that exits while a descendant holds the output is judged by what it said', async () => {
  const script = `
    const { spawn } = require('node:child_process')
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 7000)'], {
      detached: true,
      stdio: ['ignore', 'inherit', 'inherit']
    }).unref()
    process.stderr.write('Tests:       1 failed, 1 total\\n')
    process.exitCode = 1
  `
  const started = Date.now()
  assert.equal(await verdict([process.execPath, '-e', script, '--']), 'killed')
  assert.ok(Date.now() - started < LIMIT_MS)
})

// Scenario: the worker count is spelled in each supported way. Rule: the in-band rerun drops every spelling after the runner.
test('the in-band rerun drops every spelling of the worker count after the runner', async () => {
  for (const workers of [
    ['-w', '2'],
    ['-w=2'],
    ['-w2'],
    ['--maxWorkers=2'],
    ['--max-workers=2'],
    ['--max-workers', '2']
  ]) {
    const script = `
      const args = process.argv.slice(1)
      if (args.includes('--runInBand')) {
        const left = args.filter((a) => /^(-w|--max)/.test(a) || a === '2')
        process.stderr.write(left.length === 0 ? 'Tests:       1 failed, 1 total\\n' : '')
      }
      process.exitCode = 1
    `
    const command = [process.execPath, '-e', script, '--', 'node_modules/.bin/jest', ...workers]
    assert.equal(await verdict(command), 'killed-after-rerun', workers.join(' '))
  }
})

// Scenario: the package manager is given its own -w before jest. Rule: the in-band rerun keeps it.
test("the in-band rerun keeps the package manager's own -w", async () => {
  const script = `
    const args = process.argv.slice(1)
    if (args.includes('--runInBand')) {
      const kept = args[0] === '-w' && args[1] === 'pkg'
      process.stderr.write(kept ? 'Tests:       1 failed, 1 total\\n' : '')
    }
    process.exitCode = 1
  `
  for (const rest of [['-w', 'pkg', 'jest']]) {
    const command = [process.execPath, '-e', script, '--', ...rest]
    assert.equal(await verdict(command), 'killed-after-rerun', rest.join(' '))
  }
})

/** A repository with one table, whose `typescript` is the one this test file resolves. */
function repositoryWithTable() {
  const root = mkdtempSync(join(tmpdir(), 'const-tables-'))
  const typescript = createRequire(import.meta.url).resolve('typescript')
  mkdirSync(join(root, 'node_modules', 'typescript'), { recursive: true })
  writeFileSync(
    join(root, 'node_modules', 'typescript', 'index.js'),
    `module.exports = require(${JSON.stringify(typescript)})\n`
  )
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 't.ts'), "export const T = ['a'] as const\n")
  execFileSync('git', ['init', '--quiet'], { ...CHILD_LIMITS, cwd: root, env: ENV })
  execFileSync('git', ['add', 'src'], { ...CHILD_LIMITS, cwd: root, env: ENV })
  return root
}

// Scenario: the command fails in band on the unmutated file. Rule: the run is refused with exit 2, since every mutant would read as killed.
test('the run is refused when the command fails in band on the unmutated file', () => {
  // Passes as given on the unmutated file and crashes on a mutant; in band it always fails.
  const script = `
    if (process.argv.includes('--runInBand')) {
      process.stderr.write('Tests:       1 failed, 1 total\\n')
      process.exitCode = 1
    } else {
      const text = require('node:fs').readFileSync(process.env.MUTATED_FILE, 'utf8')
      process.exitCode = text.includes("'a'") ? 0 : 1
    }
  `
  const root = repositoryWithTable()
  try {
    const run = runNode([
      SCRIPT,
      '--root',
      root,
      '--',
      process.execPath,
      '-e',
      script,
      '--',
      'jest'
    ])
    assert.equal(run.status, 2, run.stdout + run.stderr)
    assert.match(run.stderr, /--runInBand.*unmutated file src\/t\.ts/)
    assert.doesNotMatch(run.stderr, /KILLED/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Scenario: the command edits a file whose turn comes later. Rule: that file is left as edited, and the run is refused with exit 2.
test('a file edited before its turn is left as edited, and the run is refused', () => {
  // While src/t.ts is mutated, the command appends to src/u.ts, whose turn comes later.
  const script = `
    const fs = require('node:fs')
    const text = fs.readFileSync(process.env.MUTATED_FILE, 'utf8')
    if (text.includes("'a'") || text.includes("'b'")) {
      process.exitCode = 0
    } else {
      if (process.env.MUTATED_FILE === 'src/t.ts') fs.appendFileSync('src/u.ts', '// edit')
      process.stderr.write('Tests:       1 failed, 1 total\\n')
      process.exitCode = 1
    }
  `
  const root = repositoryWithTable()
  try {
    writeFileSync(join(root, 'src', 'u.ts'), "export const U = ['b'] as const\n")
    execFileSync('git', ['add', 'src'], { ...CHILD_LIMITS, cwd: root, env: ENV })
    const run = runNode([SCRIPT, '--root', root, '--', process.execPath, '-e', script, '--'])
    assert.equal(
      readFileSync(join(root, 'src', 'u.ts'), 'utf8'),
      "export const U = ['b'] as const\n// edit"
    )
    assert.equal(
      readFileSync(join(root, 'src', 't.ts'), 'utf8'),
      "export const T = ['a'] as const\n"
    )
    assert.equal(run.status, 2, run.stdout + run.stderr)
    assert.match(run.stderr, /src\/u\.ts changed during the run/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/** Runs the script on `root` with the given options and a command that always passes. */
function runScript(root, options) {
  return runNode([
    SCRIPT,
    '--root',
    root,
    ...options,
    '--',
    process.execPath,
    '-e',
    'process.exit(0)',
    '--'
  ])
}

// Scenario: --only matches no table. Rule: the run exits 2 and names the text, because a run that tested nothing is not a success.
test('an --only that matches no table exits 2 and names the text, instead of reporting a clean run', () => {
  const root = repositoryWithTable()
  try {
    for (const only of ['no-such-path', 'u']) {
      writeFileSync(join(root, 'src', 'u.ts'), 'export const U = { z: 1 }\n')
      execFileSync('git', ['add', 'src'], { ...CHILD_LIMITS, cwd: root, env: ENV })
      const run = runScript(root, ['--only', only])
      assert.equal(run.status, 2, run.stdout + run.stderr)
      assert.ok(
        run.stderr.includes(`No \`as const\` table matched --only "${only}"; nothing was tested.`),
        run.stderr
      )
      assert.doesNotMatch(run.stdout, /Every mutant/)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Scenario: no file holds a table and --only is absent. Rule: the run exits 0 and says nothing was tested.
test('a run without --only in a repository with no table exits 0 and says so', () => {
  const root = repositoryWithTable()
  try {
    writeFileSync(join(root, 'src', 't.ts'), 'export const T = { z: 1 }\n')
    const run = runScript(root, [])
    assert.equal(run.status, 0, run.stdout + run.stderr)
    assert.match(run.stdout, /There is no `as const` table to mutate; nothing was tested\./)
    assert.doesNotMatch(run.stdout, /Every mutant/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Scenario: git fails, or dies from a signal, when listing files. Rule: the run ends with exit 2 and a message, never as no table with exit 0.
test('a file listing that fails or is killed ends the run with exit 2, never as "no table"', () => {
  // The time bound is not reached here; this pins what a failed listing does.
  for (const body of ['process.exitCode = 1', "process.kill(process.pid, 'SIGKILL')"]) {
    const root = repositoryWithTable()
    try {
      const bin = join(root, 'fake-bin')
      mkdirSync(bin)
      writeFileSync(join(bin, 'git'), `#!${process.execPath}\n${body}\n`)
      chmodSync(join(bin, 'git'), 0o755)
      const run = runNode(
        [SCRIPT, '--root', root, '--', process.execPath, '-e', 'process.exit(0)', '--'],
        { ...ENV, PATH: `${bin}${delimiter}${ENV.PATH}` }
      )
      assert.equal(run.status, 2, `${body}: ${run.stdout}${run.stderr}`)
      assert.ok(run.stderr.trim() !== '', 'the failure is reported')
      assert.doesNotMatch(run.stdout, /no `as const` table/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})

// Scenario: the script is started through a symlinked directory. Rule: the entry-point guard compares real paths, so the run is not skipped.
test('the script runs when started through a symlinked path', () => {
  // Node resolves the module's own URL to the real file and leaves argv[1] as it was spelled,
  // so a guard comparing the two spellings would skip the run and still exit 0.
  const root = mkdtempSync(join(tmpdir(), 'const-tables-link-'))
  try {
    // A junction needs no privilege on Windows; other systems ignore the type.
    symlinkSync(dirname(SCRIPT), join(root, 'linked'), 'junction')
    const run = runNode([join(root, 'linked', basename(SCRIPT))])
    assert.equal(run.status, 2, run.stdout + run.stderr)
    assert.match(run.stderr, /^Usage: /)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Scenario: `git ls-files` ignores SIGTERM and never answers. Rule: the listing is bounded by
// CHILD_LIMITS and killed with SIGKILL, so the run ends with exit 2 and ETIMEDOUT, never hangs.
test('a file listing that hangs is killed at its limit and ends the run with exit 2', () => {
  const root = repositoryWithTable()
  try {
    const bin = join(root, 'fake-bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'git'), '#!/bin/sh\ntrap "" TERM\nexec sleep 60\n')
    chmodSync(join(bin, 'git'), 0o755)
    // The shipped limit is half a minute; the copy gets half a second so the case ends at once.
    const shipped = readFileSync(SCRIPT, 'utf8')
    const shortened = shipped.replace(/timeout: 30_000/, 'timeout: 500')
    assert.notEqual(shortened, shipped, 'the script has no 30_000 ms CHILD_LIMITS to shorten')
    const copy = join(root, 'copy.mjs')
    writeFileSync(copy, shortened)
    const started = Date.now()
    const run = runNode(
      [copy, '--root', root, '--', process.execPath, '-e', 'process.exit(0)', '--'],
      {
        ...ENV,
        PATH: `${bin}${delimiter}${ENV.PATH}`
      }
    )
    // The fake git sleeps 60 s and ignores SIGTERM, so only an early SIGKILL ends the run sooner.
    assert.ok(Date.now() - started < 20_000, 'the hung git was not killed')
    assert.equal(run.status, 2, run.stdout + run.stderr)
    assert.match(run.stderr, /ETIMEDOUT/)
    assert.doesNotMatch(run.stdout, /no `as const` table/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/**
 * Whether `pid` is still executing. A killed process that nobody has reaped yet, which is what an
 * orphan is in a container whose PID 1 does not reap, still answers signal 0, so on Linux the state
 * in /proc decides: Z (zombie) and X (dead) are gone. The state is the first field after the last
 * `)`, because the command name sits in parentheses and may itself contain one. Elsewhere the
 * signal alone decides.
 */
function isRunning(pid) {
  try {
    process.kill(pid, 0)
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
  if (process.platform !== 'linux') return true
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return !['Z', 'X'].includes(stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3))
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return false
    throw error
  }
}

// Scenario: a test command ignores SIGTERM and never ends, and so does a child of its own.
// Rule: the run limit kills the whole process group with SIGKILL, so the verdict is a timeout
// and neither process is left running.
test('a command that ignores SIGTERM, with a child that does too, is a timeout and both are gone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'const-tables-group-'))
  const pids = join(dir, 'pids.json')
  const hang = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"
  const script = `
    const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(hang)}], { stdio: 'ignore' })
    require('node:fs').writeFileSync(${JSON.stringify(pids)}, JSON.stringify([process.pid, child.pid]))
    ${hang}
  `
  try {
    assert.equal(await verdict([process.execPath, '-e', script, '--']), 'timeout')
    const running = JSON.parse(readFileSync(pids, 'utf8'))
    assert.equal(running.length, 2)
    for (let wait = 0; wait < 60 && running.some(isRunning); wait += 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50))
    }
    assert.deepEqual(running.filter(isRunning), [], 'a process of the command outlived the run')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** The text of the table file in `repositoryWithTable`. */
const TABLE_TEXT = "export const T = ['a'] as const\n"

/** Starts the script on `root` with `script` as the test command and collects what it writes. */
function startRun(root, script) {
  const child = spawn(
    process.execPath,
    [SCRIPT, '--root', root, '--', process.execPath, '-e', script, '--'],
    { ...CHILD_LIMITS, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  const run = { child, stderr: '' }
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => (run.stderr += chunk))
  child.stdout.resume()
  run.closed = new Promise((done) =>
    child.once('close', (status, signal) => done({ status, signal }))
  )
  return run
}

/** Resolves once `file` exists, and fails when it does not appear within twenty seconds. */
async function appears(file) {
  for (let wait = 0; wait < 400 && !existsSync(file); wait += 1) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
  }
  assert.ok(existsSync(file), `${file} did not appear`)
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  for (const phase of ['a mutant', 'the first run on the unmutated file']) {
    // Scenario: the script gets `signal` while the command runs on `phase`, and the command hangs.
    // Rule: the run stops at once with exit 2 and one fixed line, and the source file ends as it began.
    test(`${signal} during ${phase} ends the run with exit 2, one line, and the file as it was`, async () => {
      const root = repositoryWithTable()
      try {
        const marker = join(root, 'started')
        const script = `
          const fs = require('node:fs')
          const mutated = fs.readFileSync(process.env.MUTATED_FILE, 'utf8') !== ${JSON.stringify(TABLE_TEXT)}
          if (${phase === 'a mutant' ? 'mutated' : 'true'}) {
            fs.writeFileSync(${JSON.stringify(marker)}, String(mutated))
            setInterval(() => {}, 1000)
          } else {
            process.exitCode = 0
          }
        `
        const run = startRun(root, script)
        await appears(marker)
        // The command is running, so the file holds a mutant exactly when the phase says so.
        assert.equal(readFileSync(marker, 'utf8'), String(phase === 'a mutant'))
        assert.equal(
          readFileSync(join(root, 'src', 't.ts'), 'utf8') !== TABLE_TEXT,
          phase === 'a mutant'
        )
        run.child.kill(signal)
        assert.deepEqual(await run.closed, { status: 2, signal: null }, run.stderr)
        assert.equal(
          run.stderr,
          'Interrupted: the run was stopped and the source file is back to its original text.\n'
        )
        assert.equal(readFileSync(join(root, 'src', 't.ts'), 'utf8'), TABLE_TEXT)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  }
}
