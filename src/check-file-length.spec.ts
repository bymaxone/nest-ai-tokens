/**
 * @fileoverview Pins `scripts/check-file-length.mjs`, the gate for the 800-line rule. It is plain
 * Node, so each case runs it the way CI does, as a child process against a throwaway git
 * repository, and asserts the exit code and the printed problems.
 *
 * @layer tests
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/**
 * Limits on every child process. A hung one is killed outright, since a child can ignore
 * SIGTERM. A synchronous call then fails with ETIMEDOUT; an asynchronous `spawn` closes with a null
 * code and the signal SIGKILL, and emits no error.
 */
const CHILD_LIMITS = { timeout: 60_000, killSignal: 'SIGKILL' } as const

/** A finished child run, or its error: a timeout fails the case by name, not as a bare status. */
function checked<T extends { readonly error?: Error }>(result: T): T {
  if (result.error) throw result.error
  return result
}

const SCRIPT = resolve(__dirname, '..', 'scripts', 'check-file-length.mjs')

interface Result {
  readonly status: number | null
  readonly output: string
}

const roots: string[] = []

/**
 * The environment without git's variables. A git hook exports GIT_DIR and others, and a fixture's git command
 * would then write to that repository. Passed to every child: deleting from Jest's `process.env` does not
 * reach them.
 */
const ENV = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
)

/** A text of `count` lines, each ending in a line feed. */
const lines = (count: number): string => 'x\n'.repeat(count)

/** Lays out a git repository holding `files` (path to text), all added to the index. */
function repo(files: Record<string, string>, baseline: unknown = { files: {} }): string {
  const root = mkdtempSync(join(tmpdir(), 'file-length-spec-'))
  roots.push(root)
  checked(spawnSync('git', ['init', '-q'], { ...CHILD_LIMITS, cwd: root, env: ENV }))
  const all: Record<string, string> = { ...files }
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(join(root, dirname(path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  mkdirSync(join(root, 'scripts'), { recursive: true })
  writeFileSync(join(root, 'scripts', 'file-length-baseline.json'), JSON.stringify(baseline))
  checked(spawnSync('git', ['add', '-A'], { ...CHILD_LIMITS, cwd: root, env: ENV }))
  return root
}

/** Runs the script in `root` and returns its exit status and combined output. */
function run(root: string, ...args: string[]): Result {
  const result = checked(
    spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], {
      ...CHILD_LIMITS,
      encoding: 'utf8',
      env: ENV
    })
  )
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

/** Commits the index as the base revision of `root`, so `--base HEAD` can read the baseline from it. */
function commitBase(root: string): void {
  checked(
    spawnSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'base'],
      { ...CHILD_LIMITS, cwd: root, env: ENV }
    )
  )
}

/** Rewrites the working-tree baseline of `root` without committing it. */
function setBaseline(root: string, baseline: unknown): void {
  writeFileSync(join(root, 'scripts', 'file-length-baseline.json'), JSON.stringify(baseline))
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('check-file-length', () => {
  // Files of 800 lines and fewer pass: the limit allows the line it names.
  it('passes when every source file is within the limit, 800 lines included', () => {
    const result = run(repo({ 'src/a.ts': lines(800), 'src/b.ts': lines(3) }))

    expect(result.status).toBe(0)
    expect(result.output).toContain('within 800 lines')
  })

  // One line over the limit and off the baseline fails, naming the file.
  it('fails a source file of 801 lines that is not on the baseline', () => {
    const result = run(repo({ 'src/big.ts': lines(801) }))

    expect(result.status).toBe(1)
    expect(result.output).toContain('src/big.ts has 801 lines, over the limit of 800')
  })

  // An unterminated last line counts, so dropping the final newline hides nothing.
  it('counts a last line that has no line feed', () => {
    // 800 feeds plus an unterminated line is 801 lines.
    const result = run(repo({ 'src/big.ts': `${lines(800)}last` }))

    expect(result.status).toBe(1)
    expect(result.output).toContain('src/big.ts has 801 lines')
  })

  // Every source extension is measured, in any source directory.
  it.each(['src/a.ts', 'src/a.tsx', 'scripts/a.mjs', 'scripts/a.cjs', 'test/a.js', 'src/a.mts'])(
    'checks %s',
    (path) => {
      expect(run(repo({ [path]: lines(900) })).status).toBe(1)
    }
  )

  // Prose and data are out of scope, however long.
  it.each(['README.md', 'pnpm-lock.yaml', 'package.json', 'data.txt'])('ignores %s', (path) => {
    // Markdown, lockfiles and data have no layers to split.
    expect(run(repo({ [path]: lines(2000) })).status).toBe(0)
  })

  // Only tracked files are measured, so local scratch never fails the gate.
  it('ignores an untracked file', () => {
    const root = repo({ 'src/a.ts': lines(3) })
    writeFileSync(join(root, 'src', 'untracked.ts'), lines(2000))

    expect(run(root).status).toBe(0)
  })

  // A frozen file at its recorded length passes: inherited length is not a new failure.
  it('passes a baselined file that is exactly at its recorded length', () => {
    const root = repo({ 'src/big.ts': lines(950) }, { files: { 'src/big.ts': 950 } })

    expect(run(root).status).toBe(0)
  })

  // A frozen file may not grow.
  it('fails a baselined file that grew past its recorded length', () => {
    const root = repo({ 'src/big.ts': lines(951) }, { files: { 'src/big.ts': 950 } })

    const result = run(root)

    expect(result.status).toBe(1)
    expect(result.output).toContain('src/big.ts grew from 950 to 951 lines')
  })

  // A shorter frozen file fails until its entry follows, so the number stays true.
  it('fails a baselined file that shrank but is still over, until the entry is lowered', () => {
    const root = repo({ 'src/big.ts': lines(900) }, { files: { 'src/big.ts': 950 } })

    const result = run(root)

    expect(result.status).toBe(1)
    expect(result.output).toContain('Lower its baseline entry from 950 to 900')
  })

  // An entry for a file back within the limit fails, so it cannot regress unnoticed.
  it('fails a baselined file that is now within the limit', () => {
    const root = repo({ 'src/big.ts': lines(800) }, { files: { 'src/big.ts': 950 } })

    const result = run(root)

    expect(result.status).toBe(1)
    expect(result.output).toContain(
      'src/big.ts is on the baseline but is no longer over 800 lines or tracked'
    )
  })

  // An entry for a removed file fails, so a later file cannot inherit it.
  it('fails a baselined file that is no longer tracked', () => {
    const root = repo({ 'src/a.ts': lines(3) }, { files: { 'src/gone.ts': 950 } })

    const result = run(root)

    expect(result.status).toBe(1)
    expect(result.output).toContain('src/gone.ts is on the baseline')
  })

  // All problems are listed in one run, with their count.
  it('reports every problem, not only the first', () => {
    const root = repo(
      { 'src/new.ts': lines(900), 'src/old.ts': lines(960) },
      { files: { 'src/old.ts': 950, 'src/gone.ts': 900 } }
    )

    const result = run(root)

    expect(result.status).toBe(1)
    expect(result.output).toContain('src/new.ts has 900 lines')
    expect(result.output).toContain('src/old.ts grew')
    expect(result.output).toContain('src/gone.ts is on the baseline')
    expect(result.output).toContain('3 file-length problem(s)')
  })

  // A baseline that is not one fails the run instead of reading as empty.
  it.each([
    ['a missing files table', {}],
    ['a files array', { files: [] }],
    ['a recorded length at or under the limit', { files: { 'src/a.ts': 800 } }],
    ['a non-integer length', { files: { 'src/a.ts': 'long' } }]
  ])('rejects a baseline with %s', (_label, baseline) => {
    const result = run(repo({ 'src/a.ts': lines(3) }, baseline))

    expect(result.status).not.toBe(0)
    expect(result.output).toContain('file-length-baseline.json')
  })

  // `--baseline` replaces the default path.
  it('reads the baseline named by --baseline', () => {
    const root = repo({ 'src/big.ts': lines(900) })
    const other = join(root, 'elsewhere.json')
    writeFileSync(other, JSON.stringify({ files: { 'src/big.ts': 900 } }))

    expect(run(root, '--baseline', other).status).toBe(0)
  })

  // A missing value fails instead of falling back to a default the caller did not ask for.
  it.each(['--baseline', '--base'])('refuses %s without a value', (name) => {
    const result = run(repo({ 'src/a.ts': lines(3) }), name)

    expect(result.status).toBe(2)
    expect(result.output).toContain(`${name} needs a value.`)
  })

  describe('generated directories', () => {
    // A listed generated directory is skipped and nothing beside it is.
    it('does not count a file under a listed one, and still counts its neighbours', () => {
      const root = repo(
        { 'src/api/generated/types.ts': lines(900), 'src/api/client.ts': lines(900) },
        { files: {}, generated: ['src/api/generated/'] }
      )

      const result = run(root)

      expect(result.status).toBe(1)
      expect(result.output).toContain('src/api/client.ts has 900 lines')
      expect(result.output).not.toContain('types.ts')
    })

    // An exclusion that could hide written code fails the run.
    it.each([
      ['not a list', 'src/generated/'],
      ['a directory not named generated', ['src/']],
      ['a name that only ends like it', ['src/not-generated/']],
      ['a file', ['src/generated/a.ts']],
      ['a non-string', [1]]
    ])('rejects %s', (_label, generated) => {
      const result = run(repo({ 'src/a.ts': lines(3) }, { files: {}, generated }))

      expect(result.status).not.toBe(0)
      expect(result.output).toContain('file-length-baseline.json')
    })
  })

  describe('against a base revision', () => {
    // The baseline in a pull request is the pull request's own file, so on its own it can be edited to
    // admit a new offender; the base revision's baseline is the one that cannot be argued with.
    const big = (count: number): Record<string, string> => ({ 'src/big.ts': lines(count) })

    // An unchanged baseline passes against its base.
    it('passes when the baseline is unchanged from the base', () => {
      const root = repo(big(950), { files: { 'src/big.ts': 950 } })
      commitBase(root)

      expect(run(root, '--base', 'HEAD').status).toBe(0)
    })

    // A change cannot admit its own new offender by listing it.
    it('fails an entry the base did not have', () => {
      const root = repo({ 'src/a.ts': lines(3) })
      commitBase(root)
      writeFileSync(join(root, 'src', 'new.ts'), lines(900))
      setBaseline(root, { files: { 'src/new.ts': 900 } })
      checked(spawnSync('git', ['add', '-A'], { ...CHILD_LIMITS, cwd: root, env: ENV }))

      const result = run(root, '--base', 'HEAD')

      expect(result.status).toBe(1)
      expect(result.output).toContain(
        'src/new.ts is on the baseline but the base revision does not have it'
      )
    })

    // A change cannot raise a recorded length.
    it('fails an entry raised above the base', () => {
      const root = repo(big(950), { files: { 'src/big.ts': 950 } })
      commitBase(root)
      writeFileSync(join(root, 'src', 'big.ts'), lines(1000))
      setBaseline(root, { files: { 'src/big.ts': 1000 } })
      checked(spawnSync('git', ['add', '-A'], { ...CHILD_LIMITS, cwd: root, env: ENV }))

      const result = run(root, '--base', 'HEAD')

      expect(result.status).toBe(1)
      expect(result.output).toContain(
        'src/big.ts is recorded at 1000 lines, above 950 on the base revision'
      )
    })

    // In a monorepo the baseline path is relative to the package: read from the repository top it would be
    // missed, and every entry the base does have refused.
    it('compares with the base revision when the root is below the repository top', () => {
      const top = repo({
        'pkg/src/big.ts': lines(950),
        'pkg/scripts/file-length-baseline.json': JSON.stringify({ files: { 'src/big.ts': 950 } })
      })
      commitBase(top)

      expect(run(join(top, 'pkg'), '--base', 'HEAD').status).toBe(0)
    })

    // Lowering an entry is the baseline shrinking, which is allowed.
    it('passes an entry lowered below the base', () => {
      const root = repo(big(950), { files: { 'src/big.ts': 950 } })
      commitBase(root)
      writeFileSync(join(root, 'src', 'big.ts'), lines(900))
      setBaseline(root, { files: { 'src/big.ts': 900 } })

      expect(run(root, '--base', 'HEAD').status).toBe(0)
    })

    // Removing the entry of a fixed file is allowed.
    it('passes an entry removed because the file is now within the limit', () => {
      const root = repo(big(950), { files: { 'src/big.ts': 950 } })
      commitBase(root)
      writeFileSync(join(root, 'src', 'big.ts'), lines(10))
      setBaseline(root, { files: {} })

      expect(run(root, '--base', 'HEAD').status).toBe(0)
    })

    // A base with no baseline lists nothing, so the new file may list nothing.
    it('reads a base revision without a baseline as an empty one', () => {
      // Otherwise deleting the file in one change would let the next list any offender.
      const root = mkdtempSync(join(tmpdir(), 'file-length-spec-'))
      roots.push(root)
      checked(spawnSync('git', ['init', '-q'], { ...CHILD_LIMITS, cwd: root, env: ENV }))
      writeFileSync(join(root, 'a.ts'), lines(3))
      checked(spawnSync('git', ['add', '-A'], { ...CHILD_LIMITS, cwd: root, env: ENV }))
      commitBase(root)
      mkdirSync(join(root, 'scripts'))
      setBaseline(root, { files: { 'src/old.ts': 900 } })
      mkdirSync(join(root, 'src'))
      writeFileSync(join(root, 'src', 'old.ts'), lines(900))
      checked(spawnSync('git', ['add', '-A'], { ...CHILD_LIMITS, cwd: root, env: ENV }))

      const result = run(root, '--base', 'HEAD')

      expect(result.status).toBe(1)
      expect(result.output).toContain(
        'src/old.ts is on the baseline but the base revision does not have it'
      )
    })

    // A wrong `--base` fails instead of comparing with nothing.
    it('fails when the base revision does not exist', () => {
      const root = repo({ 'src/a.ts': lines(3) })
      commitBase(root)

      const result = run(root, '--base', 'no-such-ref')

      expect(result.status).not.toBe(0)
      expect(result.output).toContain('no-such-ref')
    })

    // Without `--base` only the working tree is judged.
    it('does not compare with any base when none is given', () => {
      const root = repo(big(950), { files: { 'src/big.ts': 950 } })
      commitBase(root)
      writeFileSync(join(root, 'src', 'big.ts'), lines(1000))
      setBaseline(root, { files: { 'src/big.ts': 1000 } })
      checked(spawnSync('git', ['add', '-A'], { ...CHILD_LIMITS, cwd: root, env: ENV }))

      expect(run(root).status).toBe(0)
    })
  })
})
