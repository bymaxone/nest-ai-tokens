/**
 * @fileoverview Pins `scripts/check-function-length.mjs`, the gate for the 50-line limit on a function or a test
 * body: how it compares with the baseline and with a base revision, how nested functions are
 * reported, what `--write-baseline` writes, and that the committed baseline is the generated one.
 * It is plain Node, so each case runs it the way CI does, as a child process against a throwaway
 * git repository, and asserts the exit code and the printed problems.
 *
 * @layer tests
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

const SCRIPT = resolve(__dirname, '..', 'scripts', 'check-function-length.mjs')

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

/** A segment of a key, as the format specifies them: a kind first, then its strings. */
type Segment = string[]

/**
 * The key the baseline holds for a function, written out from the format's definition and not by
 * the script: `[path, ...segments]`, with a trailing ordinal from 2.
 */
function keyOf(path: string, segments: Segment[], ordinal = 1): string {
  return JSON.stringify(ordinal === 1 ? [path, ...segments] : [path, ...segments, ordinal])
}

/** A top-level function `name` in `src/a.ts`. */
function fnKey(name: string, ordinal = 1): string {
  return keyOf('src/a.ts', [['fn', name]], ordinal)
}

/** `lines` lines of statements, for the inside of a body. */
function statements(lines: number): string {
  return '  work()\n'.repeat(lines)
}

/** A function declaration named `name` spanning exactly `lines` lines, signature and brace included. */
function declaration(name: string, lines: number): string {
  return `function ${name}() {\n${statements(lines - 2)}}\n`
}

/** Lays out a git repository holding `files` (path to text), all added to the index. */
function repo(files: Record<string, string>, functions: Record<string, number> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'function-length-spec-'))
  roots.push(root)
  checked(spawnSync('git', ['init', '-q'], { ...CHILD_LIMITS, cwd: root, env: ENV }))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, dirname(path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  mkdirSync(join(root, 'scripts'), { recursive: true })
  writeBaseline(root, functions)
  checked(spawnSync('git', ['add', '-A'], { ...CHILD_LIMITS, cwd: root, env: ENV }))
  return root
}

/** Writes the working-tree baseline of `root` without committing it. */
function writeBaseline(root: string, functions: unknown): void {
  writeFileSync(
    join(root, 'scripts', 'function-length-baseline.json'),
    JSON.stringify({ functions })
  )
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

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('check-function-length', () => {
  describe('against the baseline', () => {
    const KEY = fnKey('big')
    const NAME = 'src/a.ts::big'

    /**
     * An offender frozen at its recorded length must not block a change,
     * or adopting the gate would require splitting every long function first.
     */
    it('passes a function at its recorded length', () => {
      expect(run(repo({ 'src/a.ts': declaration('big', 60) }, { [KEY]: 60 })).status).toBe(0)
    })

    /**
     * The baseline only tolerates what already exists. Letting a listed function
     * grow would turn its entry into a licence to keep adding to it.
     */
    it('fails a baselined function that grew', () => {
      const result = run(repo({ 'src/a.ts': declaration('big', 61) }, { [KEY]: 60 }))

      expect(result.status).toBe(1)
      expect(result.output).toContain(
        `${NAME} grew from 60 to 61 lines. A baselined function may only shrink.`
      )
    })

    /**
     * An entry left above the real length is headroom to grow back into,
     * so a shrink has to be recorded.
     */
    it('fails until the entry of a function that shrank is lowered', () => {
      const result = run(repo({ 'src/a.ts': declaration('big', 55) }, { [KEY]: 60 }))

      expect(result.status).toBe(1)
      expect(result.output).toContain('Lower its baseline entry from 60 to 55')
    })

    /**
     * At exactly 50 lines the function is fixed. A leftover entry would let it
     * cross the limit again unnoticed.
     */
    it('fails until the entry of a function now within the limit is removed', () => {
      const result = run(repo({ 'src/a.ts': declaration('big', 50) }, { [KEY]: 60 }))

      expect(result.status).toBe(1)
      expect(result.output).toContain(
        `${NAME} now spans 50 lines, within the limit. Remove its entry.`
      )
    })

    /** A dead entry could later admit a new long function that takes the same name. */
    it('fails until the entry of a function that no longer exists is removed', () => {
      const result = run(repo({ 'src/a.ts': 'export {}\n' }, { [KEY]: 60 }))

      expect(result.status).toBe(1)
      expect(result.output).toContain(
        `${NAME} is on the baseline but no longer exists. Remove its entry.`
      )
    })

    /**
     * Same-named offenders are told apart by number. Losing one must retire only
     * the numbered entry, not report the survivor as new.
     */
    it('reports the stale entry of a numbered offender that is gone while its namesake stays', () => {
      const baseline = { [KEY]: 60, [fnKey('big', 2)]: 60 }

      const result = run(repo({ 'src/a.ts': declaration('big', 60) }, baseline))

      expect(result.output).toContain(
        `${NAME} #2 is on the baseline but no longer exists. Remove its entry.`
      )
      expect(result.output).not.toContain(`${NAME} spans`)
    })

    /**
     * With the numbered function gone and its name short, the advice is that the
     * name is within the limit, not that the function vanished.
     */
    it('says a numbered entry is within the limit when its name no longer has two offenders', () => {
      const baseline = { [fnKey('big')]: 60, [fnKey('big', 2)]: 60 }

      const result = run(repo({ 'src/a.ts': declaration('big', 40) }, baseline))

      expect(result.output).toContain(`src/a.ts::big #2 now spans 40 lines, within the limit.`)
    })

    /**
     * A namesake at 51 lines is still an offender, so the extra entry must not be
     * described as a function that came within the limit.
     */
    it('calls a numbered entry gone, not within the limit, while its namesake spans 51 lines', () => {
      const baseline = { [KEY]: 60, [fnKey('big', 2)]: 60 }

      const result = run(repo({ 'src/a.ts': declaration('big', 51) }, baseline))

      expect(result.output).toContain(
        `${NAME} #2 is on the baseline but no longer exists. Remove its entry.`
      )
      expect(result.output).not.toContain('within the limit')
    })

    /**
     * A rename shows up as one new offender plus one stale entry. Each message must
     * point at the other, or they read as two unrelated problems.
     */
    it('names both sides of a rename', () => {
      const result = run(repo({ 'src/a.ts': declaration('renamed', 60) }, { [KEY]: 60 }))

      expect(result.output).toContain(
        'If it was renamed, its old entry `src/a.ts::big` is the stale one below.'
      )
      expect(result.output).toContain('If it was renamed, the new offender is `src/a.ts::renamed`.')
      expect(result.output).toContain('2 function-length problem(s).')
    })

    /**
     * The rename hint matches by file. Pairing entries across files would suggest
     * a connection the gate has no evidence for.
     */
    it('does not link a stale entry in one file to a new offender in another', () => {
      const result = run(
        repo({ 'src/a.ts': 'export {}\n', 'src/b.ts': declaration('other', 60) }, { [KEY]: 60 })
      )

      expect(result.output).not.toContain('If it was renamed')
    })

    /**
     * Each row is a recorded count that is not an integer above 50.
     * Accepting one would leave a corrupt baseline silently in force.
     */
    it.each([
      ['a count of fifty or less', { [KEY]: 50 }],
      ['a count that is not an integer', { [KEY]: 60.5 }],
      ['a count that is not a number', { [KEY]: 'long' }]
    ])('refuses a baseline entry with %s', (_name, functions) => {
      const result = run(
        repo({ 'src/a.ts': declaration('big', 60) }, functions as Record<string, number>)
      )

      expect(result.status).not.toBe(0)
      expect(result.output).toContain('must record an integer above 50 lines')
    })

    /**
     * A `functions` value that is not a table must stop the run with the expected
     * shape, not be read as a baseline.
     */
    it('refuses a baseline that is not the expected shape', () => {
      const root = repo({ 'src/a.ts': 'export {}\n' })
      writeFileSync(
        join(root, 'scripts', 'function-length-baseline.json'),
        JSON.stringify({ functions: [] })
      )

      const result = run(root)

      expect(result.status).not.toBe(0)
      expect(result.output).toContain('expected { "functions"')
    })
  })

  describe('a function nested in another', () => {
    const nested = (inner: number): string =>
      `export function outer() {\n  const run = () => {\n${statements(inner - 2)}  }\n${statements(5)}}\n`

    /**
     * The review counts a nested function by itself and within its parent. The note
     * keeps the two reports from being read as two separate offences.
     */
    it('is measured on its own and inside its container, and says the two entries move together', () => {
      const result = run(repo({ 'src/a.ts': nested(52) }))

      expect(result.output).toContain('src/a.ts::outer > run spans 52 lines')
      expect(result.output).toContain('src/a.ts::outer spans 59 lines')
      expect(result.output).toContain(
        'It is also counted inside `src/a.ts::outer`, so that entry moves with it: this is one change, not two offenders.'
      )
    })

    /**
     * One edit inside the inner function lengthens both spans, and neither
     * baseline entry may absorb the growth silently.
     */
    it('reports growth of the inner function against both baseline entries', () => {
      const baseline = {
        [fnKey('outer')]: 59,
        [keyOf('src/a.ts', [
          ['fn', 'outer'],
          ['fn', 'run']
        ])]: 52
      }

      const result = run(repo({ 'src/a.ts': nested(53) }, baseline))

      expect(result.output).toContain('src/a.ts::outer > run grew from 52 to 53 lines')
      expect(result.output).toContain('src/a.ts::outer grew from 59 to 60 lines')
      expect(result.output).toContain('2 function-length problem(s).')
    })
  })

  describe('against a base revision', () => {
    /**
     * A string-joined key can be ambiguous, so the working baseline must be refused
     * with the bad key named rather than compared.
     */
    it('refuses a baseline key that is not a structured key, naming it', () => {
      const result = run(repo({ 'src/a.ts': declaration('big', 60) }, { 'src/a.ts::big': 60 }))

      expect(result.status).not.toBe(0)
      expect(result.output).toContain('src/a.ts::big is not a function key')
    })

    /**
     * A `--base` with no value, taken as absent, would drop the widening check
     * while the run still looked successful.
     */
    it('refuses an option that has no value instead of skipping the base comparison', () => {
      const root = repo({ 'src/a.ts': declaration('big', 60) }, { [fnKey('big')]: 60 })
      commitBase(root)

      for (const option of ['--base', '--baseline']) {
        const result = run(root, option)

        expect(result.status).toBe(2)
        expect(result.output).toContain(`${option} needs a value.`)
      }
    })

    describe('whose baseline predates structured keys', () => {
      /** A repository whose base commit holds `files` and a baseline in the earlier string format. */
      function legacyBase(files: Record<string, string>, legacy: Record<string, number>): string {
        const root = repo(files, legacy)
        commitBase(root)
        return root
      }

      /**
       * Moving to structured keys must not fail a repository whose base still holds
       * string keys when no function changed.
       */
      it('reads the base from its sources, so an unchanged entry passes', () => {
        const root = legacyBase({ 'src/a.ts': declaration('big', 60) }, { 'src/a.ts::big': 60 })
        writeBaseline(root, { [fnKey('big')]: 60 })

        expect(run(root, '--base', 'HEAD').status).toBe(0)
      })

      /**
       * The legacy format must not become a way around the ratchet: raised and added
       * entries are still measured against the base sources.
       */
      it('still refuses an entry raised above the base and one the base did not have', () => {
        const root = legacyBase({ 'src/a.ts': declaration('big', 60) }, { 'src/a.ts::big': 60 })
        writeFileSync(join(root, 'src/a.ts'), declaration('big', 70) + declaration('other', 60))
        writeBaseline(root, { [fnKey('big')]: 70, [fnKey('other')]: 60 })

        const result = run(root, '--base', 'HEAD')

        expect(result.output).toContain(
          'src/a.ts::big is recorded at 70 lines, above 60 on the base revision'
        )
        expect(result.output).toContain(
          'src/a.ts::other is on the baseline but the base revision does not have it'
        )
      })

      /**
       * The base table is rebuilt from the base tree. Reading the current file list
       * instead would let a new long function count as already there.
       */
      it('does not take a file added since the base for part of the base', () => {
        const root = legacyBase({ 'src/a.ts': declaration('big', 60) }, { 'src/a.ts::big': 60 })
        writeFileSync(join(root, 'src/b.ts'), declaration('added', 60))
        checked(spawnSync('git', ['add', '-A'], { ...CHILD_LIMITS, cwd: root, env: ENV }))
        writeBaseline(root, {
          [fnKey('big')]: 60,
          [keyOf('src/b.ts', [['fn', 'added']])]: 60
        })

        const result = run(root, '--base', 'HEAD')

        expect(result.output).toContain(
          'src/b.ts::added is on the baseline but the base revision does not have it'
        )
      })

      /**
       * In joined keys, the title `x #2` collides with the second `x`. The new test
       * must not inherit that old entry.
       */
      it('does not admit a new test whose title spells the ordinal of an old one', () => {
        const test = (title: string): string => `it('${title}', () => {\n${statements(60)}})\n`
        const root = legacyBase(
          { 'src/a.spec.ts': test('x') + test('x') },
          { 'src/a.spec.ts::it x': 62, 'src/a.spec.ts::it x #2': 62 }
        )
        writeFileSync(join(root, 'src/a.spec.ts'), test('x') + test('x') + test('x #2'))
        run(root, '--write-baseline')

        const result = run(root, '--base', 'HEAD')

        expect(result.status).toBe(1)
        expect(result.output).toContain('the base revision does not have it')
      })

      /**
       * The earlier format escaped `#` in titles. Comparing those strings literally
       * would report an unchanged test as new.
       */
      it('keeps passing a title the earlier format escaped', () => {
        const root = legacyBase(
          { 'src/a.spec.ts': `it('foo#bar', () => {\n${statements(60)}})\n` },
          { 'src/a.spec.ts::it foo\\#bar': 62 }
        )
        run(root, '--write-baseline')

        expect(run(root, '--base', 'HEAD').status).toBe(0)
      })
    })

    /**
     * A package's baseline and sources are read relative to it,
     * and a base in the earlier key format makes the script read both.
     */
    it('compares with the base revision when the root is below the repository top', () => {
      const top = repo({
        'pkg/src/a.ts': declaration('big', 60),
        'pkg/scripts/function-length-baseline.json': JSON.stringify({
          functions: { 'src/a.ts::big': 60 }
        })
      })
      commitBase(top)
      const root = join(top, 'pkg')
      writeBaseline(root, { [fnKey('big')]: 60 })

      expect(run(root, '--base', 'HEAD').status).toBe(0)
    })

    /**
     * The baseline is part of the change under review, so without this a change
     * could list the long function it introduces.
     */
    it('refuses a baseline entry the base did not have', () => {
      const root = repo({ 'src/a.ts': declaration('big', 60) })
      commitBase(root)
      writeBaseline(root, { [fnKey('big')]: 60 })

      const result = run(root, '--base', 'HEAD')

      expect(result.status).toBe(1)
      expect(result.output).toContain('the base revision does not have it')
    })

    /**
     * Raising a recorded count is the other way a change could widen its own
     * baseline to admit growth.
     */
    it('refuses a baseline entry raised above the base', () => {
      const root = repo({ 'src/a.ts': declaration('big', 70) }, { [fnKey('big')]: 60 })
      commitBase(root)
      writeBaseline(root, { [fnKey('big')]: 70 })

      const result = run(root, '--base', 'HEAD')

      expect(result.output).toContain(
        'src/a.ts::big is recorded at 70 lines, above 60 on the base revision'
      )
    })

    /**
     * The base check must allow unchanged and lowered entries, not break on a base
     * without a baseline file, and never pass on a mistyped revision.
     */
    it('accepts an entry kept or lowered and an empty baseline over a base without the file, and fails on an unknown revision', () => {
      const root = repo({ 'src/a.ts': declaration('big', 60) }, { [fnKey('big')]: 60 })
      commitBase(root)

      expect(run(root, '--base', 'HEAD').status).toBe(0)
      expect(run(root, '--base', 'no-such-ref').status).not.toBe(0)

      writeFileSync(join(root, 'src', 'a.ts'), declaration('big', 55))
      writeBaseline(root, { [fnKey('big')]: 55 })

      expect(run(root, '--base', 'HEAD').status).toBe(0)

      const bare = mkdtempSync(join(tmpdir(), 'function-length-spec-'))
      roots.push(bare)
      checked(spawnSync('git', ['init', '-q'], { ...CHILD_LIMITS, cwd: bare, env: ENV }))
      mkdirSync(join(bare, 'src'), { recursive: true })
      writeFileSync(join(bare, 'src', 'a.ts'), 'export {}\n')
      checked(spawnSync('git', ['add', '-A'], { ...CHILD_LIMITS, cwd: bare, env: ENV }))
      commitBase(bare)
      mkdirSync(join(bare, 'scripts'), { recursive: true })
      writeBaseline(bare, {})

      expect(run(bare, '--base', 'HEAD').status).toBe(0)
    })

    /**
     * A base revision without the baseline file holds an empty baseline. The change that introduces the
     * file may list nothing: an entry there would be an offender it adds, admitted by its own file.
     */
    it('treats a base revision without the baseline file as an empty baseline', () => {
      const baseWithoutFile = (lines: number): string => {
        const root = repo({ 'src/a.ts': declaration('big', lines) })
        checked(
          spawnSync('git', ['rm', '-q', '--cached', 'scripts/function-length-baseline.json'], {
            ...CHILD_LIMITS,
            cwd: root,
            env: ENV
          })
        )
        commitBase(root)
        return root
      }

      const listing = baseWithoutFile(60)
      writeBaseline(listing, { [fnKey('big')]: 60 })
      const listed = run(listing, '--base', 'HEAD')

      expect(listed.status).toBe(1)
      expect(listed.output).toContain(
        'src/a.ts::big is on the baseline but the base revision does not have it'
      )
      expect(run(baseWithoutFile(20), '--base', 'HEAD').status).toBe(0)
    })
  })

  describe('--write-baseline', () => {
    /**
     * The generated file is the only permitted baseline, so it must hold exactly the
     * offenders, 50 lines excluded, in a stable order that keeps diffs readable.
     */
    it('writes every offender and nothing else, sorted, and the result passes the check', () => {
      const root = repo({
        'src/b.ts': declaration('second', 70),
        'src/a.ts':
          declaration('first', 60) +
          declaration('fine', 40) +
          declaration('atTheLimit', 50) +
          declaration('justOver', 51)
      })

      const written = run(root, '--write-baseline')
      const text = readFileSync(join(root, 'scripts', 'function-length-baseline.json'), 'utf8')

      expect(written.status).toBe(0)
      expect(written.output).toContain('Wrote 3 baseline entries')
      expect(JSON.parse(text)).toEqual({
        functions: {
          [fnKey('first')]: 60,
          [fnKey('justOver')]: 51,
          [keyOf('src/b.ts', [['fn', 'second']])]: 70
        }
      })
      expect(Object.keys((JSON.parse(text) as { functions: object }).functions)).toEqual([
        fnKey('first'),
        fnKey('justOver'),
        keyOf('src/b.ts', [['fn', 'second']])
      ])
      expect(text.endsWith('}\n')).toBe(true)
      expect(run(root).status).toBe(0)
    })

    /**
     * Regenerating with no source change must produce no diff, or every rerun would
     * create noise that hides real changes.
     */
    it('round-trips: writing again over a passing baseline leaves the file byte for byte the same', () => {
      const root = repo({ 'src/a.ts': declaration('first', 60) })
      run(root, '--write-baseline')
      const first = readFileSync(join(root, 'scripts', 'function-length-baseline.json'), 'utf8')

      run(root, '--write-baseline')
      const second = readFileSync(join(root, 'scripts', 'function-length-baseline.json'), 'utf8')

      expect(second).toBe(first)
    })

    /**
     * A clean repository still needs a readable baseline file, since the check
     * fails without a `functions` table.
     */
    it('writes an empty table for a repository with no offender', () => {
      const root = repo({ 'src/a.ts': declaration('fine', 10) })

      run(root, '--write-baseline')

      expect(
        JSON.parse(readFileSync(join(root, 'scripts', 'function-length-baseline.json'), 'utf8'))
      ).toEqual({
        functions: {}
      })
    })
  })

  describe('the committed baseline', () => {
    /**
     * A hand edit could admit or hide a function, so the committed file has to match
     * a fresh generation byte for byte.
     */
    it('is the one the script would generate for this repository, so it is never edited by hand', () => {
      const repoRoot = resolve(__dirname, '..')
      const committed = readFileSync(
        join(repoRoot, 'scripts', 'function-length-baseline.json'),
        'utf8'
      )
      const scratch = join(tmpdir(), `function-length-regenerated-${String(process.pid)}.json`)
      roots.push(scratch)

      const result = checked(
        spawnSync(
          process.execPath,
          [SCRIPT, '--root', repoRoot, '--baseline', scratch, '--write-baseline'],
          { ...CHILD_LIMITS, encoding: 'utf8', env: ENV }
        )
      )

      expect(result.status).toBe(0)
      expect(readFileSync(scratch, 'utf8')).toBe(committed)
    })
  })
})

/**
 * Runs the script with `args` and reads its output only after a pause, the way a slow reader of a pipe
 * does, so a run that exits before its output is written loses the rest. The readers are attached at
 * spawn and paused, not attached after the pause: when a child exits, Node discards what a stream with
 * no reader holds, so a run that failed early would leave no output to say why.
 */
async function runReadLate(args: string[]): Promise<Result> {
  const child = spawn(process.execPath, [SCRIPT, ...args], { ...CHILD_LIMITS, env: ENV })
  const closed = new Promise<number | null>((done) => {
    child.on('close', done)
  })
  let output = ''
  const streams = [child.stdout, child.stderr]
  for (const stream of streams) {
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
    })
    stream.pause()
  }
  await new Promise<void>((done) => setTimeout(done, 1500))
  for (const stream of streams) stream.resume()
  return { status: await closed, output }
}

describe('a long run', () => {
  /** A list longer than the pipe holds still reaches its end: exiting at once could cut it short. */
  // It waits 1.5 s on purpose before reading, so its budget is set apart from the 5 s default.
  it('prints the whole list before it exits', async () => {
    const count = 3000
    const functions = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [fnKey(`gone${String(i)}`), 60])
    )
    const result = await runReadLate(['--root', repo({ 'src/a.ts': 'export {}\n' }, functions)])
    const listed = result.output.split('is on the baseline but no longer exists').length - 1
    // The start of the output sits on both sides, so a failure prints it beside the status and the count.
    const start = result.output.slice(0, 600)
    expect({ status: result.status, listed, start }).toEqual({ status: 1, listed: count, start })
    expect(result.output).toContain(`\n${String(count)} function-length problem(s).`)
  }, 15_000)
})
