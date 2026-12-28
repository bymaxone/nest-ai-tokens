/**
 * @fileoverview Pins `scripts/check-function-length.mjs`, the gate for the 50-line limit on a function or a test
 * body: what it measures, and how test bodies, hooks and containers are told apart. It is plain
 * Node, so each case runs it the way CI does, as a child process against a throwaway git
 * repository, and asserts the exit code and the printed problems.
 *
 * @layer tests
 */
import { spawnSync } from 'node:child_process'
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

/** The first character of a template-literal placeholder, kept out of the source's own templates. */
const DOLLAR = '$'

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

/** `lines` lines of statements, for the inside of a body. */
function statements(lines: number): string {
  return '  work()\n'.repeat(lines)
}

/** A function declaration named `name` spanning exactly `lines` lines, signature and brace included. */
function declaration(name: string, lines: number): string {
  return `function ${name}() {\n${statements(lines - 2)}}\n`
}

/** A call `head(...)` whose callback spans exactly `lines` lines. */
function callback(head: string, lines: number): string {
  return `${head}(() => {\n${statements(lines - 2)}})\n`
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
  describe('what it measures', () => {
    /**
     * Pins the boundary: an off-by-one would either reject allowed functions
     * or let the first oversize one through.
     */
    it('passes a function of exactly 50 lines and fails one of 51, naming the line count', () => {
      expect(run(repo({ 'src/a.ts': declaration('fits', 50) })).status).toBe(0)

      const result = run(repo({ 'src/a.ts': declaration('tooLong', 51) }))

      expect(result.status).toBe(1)
      expect(result.output).toContain('src/a.ts::tooLong spans 51 lines, over the 50-line limit')
    })

    /**
     * Counting the doc comment would penalise documentation and disagree with how
     * the review measures a function.
     */
    it('measures from the signature to the closing brace, not from the comment above it', () => {
      const comment = `/**\n${' * about it\n'.repeat(40)} */\n`

      expect(run(repo({ 'src/a.ts': `${comment}\n\n${declaration('f', 50)}` })).status).toBe(0)
    })

    /**
     * Each row is a different syntax for a function, 51 lines long. A form the gate
     * missed would be a way past the limit, and each needs a findable name.
     */
    it.each([
      ['a function declaration', declaration('named', 51), 'src/a.ts::named'],
      ['a method', `class Box {\n  open() {\n${statements(49)}  }\n}\n`, 'src/a.ts::Box.open'],
      [
        'a constructor',
        `class Box {\n  constructor() {\n${statements(49)}  }\n}\n`,
        'src/a.ts::Box.constructor'
      ],
      [
        'a getter',
        `class Box {\n  get size() {\n${statements(48)}    return 1\n  }\n}\n`,
        'src/a.ts::Box.size'
      ],
      [
        'a setter',
        `class Box {\n  set size(v: number) {\n${statements(49)}  }\n}\n`,
        'src/a.ts::Box.size'
      ],
      [
        'an arrow assigned to a constant',
        `const make = () => {\n${statements(49)}}\n`,
        'src/a.ts::make'
      ],
      [
        'a function expression assigned to a property',
        `const table = {\n  run: function () {\n${statements(49)}  }\n}\n`,
        'src/a.ts::run'
      ],
      [
        'an anonymous callback',
        `export default [1].map(() => {\n${statements(49)}})\n`,
        'src/a.ts::<anonymous>'
      ]
    ])('measures %s', (_name, text, key) => {
      const result = run(repo({ 'src/a.ts': text }))

      expect(result.status).toBe(1)
      expect(result.output).toContain(`${key} spans 51 lines`)
    })

    /**
     * The limit covers components and test helpers too; skipping `.tsx` or `test/`
     * would leave them unchecked.
     */
    it('reads a tsx file and a file under test', () => {
      const tsx = `export const View = () => {\n${statements(49)}  return <div />\n}\n`

      expect(run(repo({ 'src/View.tsx': tsx })).output).toContain(
        'src/View.tsx::View spans 52 lines'
      )
      expect(run(repo({ 'test/b.ts': declaration('helper', 51) })).output).toContain(
        'test/b.ts::helper'
      )
    })

    /**
     * Scripts, generated code and other extensions are outside the rule. Flagging
     * them would fail repositories for code the gate does not govern.
     */
    it('leaves out what is not hand-written source in scope', () => {
      const files = {
        'scripts/tool.ts': declaration('inScripts', 80),
        'src/server/openapi/generated/schemas.ts': declaration('generated', 80),
        'src/a.js': declaration('plainJs', 80),
        'src/a.d.mts': declaration('other', 80)
      }

      expect(run(repo(files)).status).toBe(0)
    })
  })

  describe('test bodies and containers', () => {
    /**
     * Each row is a way of declaring a test whose body is 51 lines. A modifier or
     * table form the gate failed to recognise would escape under its test name.
     */
    it.each([
      ['it', `it('does it', () => {\n${statements(49)}})\n`, 'it does it'],
      ['test', `test('does it', () => {\n${statements(49)}})\n`, 'test does it'],
      ['it.only', `it.only('does it', () => {\n${statements(49)}})\n`, 'it does it'],
      ['it.skip', `it.skip('does it', () => {\n${statements(49)}})\n`, 'it does it'],
      ['it.each', `it.each([1, 2])('does %s', () => {\n${statements(49)}})\n`, 'it does %s'],
      ['it.concurrent', `it.concurrent('does it', () => {\n${statements(49)}})\n`, 'it does it'],
      ['xit', `xit('does it', () => {\n${statements(49)}})\n`, 'xit does it'],
      ['fit', `fit('does it', () => {\n${statements(49)}})\n`, 'fit does it'],
      ['xtest', `xtest('does it', () => {\n${statements(49)}})\n`, 'xtest does it'],
      [
        'an it.each template table',
        `it.each\`\n  a | b\n  ${DOLLAR}{1} | ${DOLLAR}{2}\n\`('does it', () => {\n${statements(49)}})\n`,
        'it does it'
      ],
      ['a test with a dynamic title', `it(title, () => {\n${statements(49)}})\n`, 'it <dynamic>']
    ])('measures the body of %s', (_name, text, name) => {
      const spec = `describe('Suite', () => {\n${text}})\n`
      const result = run(repo({ 'src/a.spec.ts': spec }))

      expect(result.status).toBe(1)
      expect(result.output).toContain(`src/a.spec.ts::describe Suite > ${name}`)
    })

    /**
     * A suite callback holds all its tests. Measuring it would fail ordinary spec
     * files, whichever grouping form they use.
     */
    it('keeps a describe callback and a describe.each callback out of the count', () => {
      const small = Array.from(
        { length: 30 },
        (_, i) => `it('t${String(i)}', () => {\n  work()\n})\n`
      ).join('')
      const spec = [
        `describe('Suite', () => {\n${small}})\n`,
        `describe.each([1])('each %s', () => {\n${statements(60)}})\n`,
        `context('ctx', () => {\n${statements(60)}})\n`,
        `suite('suite', () => {\n${statements(60)}})\n`,
        `describe.each\`\n  a | b\n  ${DOLLAR}{1} | ${DOLLAR}{2}\n\`('table', () => {\n${statements(60)}})\n`,
        `xdescribe('skipped', () => {\n${statements(60)}})\n`,
        `fdescribe('focused', () => {\n${statements(60)}})\n`,
        `describe.only('only', () => {\n${statements(60)}})\n`,
        `describe.skip('skip', () => {\n${statements(60)}})\n`
      ].join('')

      expect(run(repo({ 'src/a.spec.ts': spec })).status).toBe(0)
    })

    // Hooks are functions: a setup or teardown body is measured like an `it` body, with the same limit and the
    // same baseline.
    describe.each(['beforeEach', 'afterEach', 'beforeAll', 'afterAll'])('the %s hook', (hook) => {
      /**
       * Setup and teardown code can grow as long as a test, so a hook gets the same
       * limit and is reported as a hook.
       */
      it('fails over the limit, named as a hook', () => {
        const spec = `describe('Suite', () => {\n${callback(hook, 61)}})\n`
        const result = run(repo({ 'src/a.spec.ts': spec }))

        expect(result.status).toBe(1)
        expect(result.output).toContain(`src/a.spec.ts::describe Suite > hook ${hook}`)
      })

      /** Hooks share the boundary of other functions: 50 lines is still allowed. */
      it('passes at the limit', () => {
        const spec = `describe('Suite', () => {\n${callback(hook, 50)}})\n`

        expect(run(repo({ 'src/a.spec.ts': spec })).status).toBe(0)
      })
    })

    /**
     * Hooks have no title, so two of one kind need numbered keys; a shared key
     * would let one grow behind the other's entry.
     */
    it('keeps two hooks of one name in one describe apart, and holds a baselined hook to the baseline', () => {
      const spec = `describe('Suite', () => {\n${callback('beforeEach', 55)}${callback('beforeEach', 56)}})\n`
      const root = repo({ 'src/a.spec.ts': spec })

      expect(run(root).status).toBe(1)
      expect(run(root, '--write-baseline').status).toBe(0)
      const baseline = JSON.parse(
        readFileSync(join(root, 'scripts', 'function-length-baseline.json'), 'utf8')
      ) as { functions: Record<string, number> }
      expect(Object.values(baseline.functions).sort()).toEqual([55, 56])
      expect(run(root).status).toBe(0)

      writeFileSync(
        join(root, 'src', 'a.spec.ts'),
        `describe('Suite', () => {\n${callback('beforeEach', 55)}${callback('beforeEach', 57)}})\n`
      )
      expect(run(root).status).toBe(1)
    })

    /**
     * A file name can contain the characters a joined key uses as separators.
     * Both offenders must still get their own entry.
     */
    it('keeps a tracked path that spells the delimiter apart from a title that does', () => {
      const test = `it('foo.ts::g', () => {\n${statements(49)}})\n`
      const root = repo({
        'src/a.spec.ts': test,
        'src/a.spec.ts::it foo.ts': declaration('g', 51)
      })

      run(root, '--write-baseline')
      const baseline = JSON.parse(
        readFileSync(join(root, 'scripts', 'function-length-baseline.json'), 'utf8')
      ) as { functions: Record<string, number> }

      expect(Object.keys(baseline.functions)).toHaveLength(2)
      expect(run(root).status).toBe(0)
    })

    /**
     * A suite titled like a nesting path must not take over the entry of the test
     * that is really nested, which would admit a new long test.
     */
    it('does not let a suite title spell the path of nested suites', () => {
      const test = (lines: number): string => `it('case', () => {\n${statements(lines)}})\n`
      const nested = (lines: number): string =>
        `describe('outer', () => {\ndescribe('inner', () => {\n${test(lines)}})\n})\n`
      const spelled = `describe('outer > describe inner', () => {\n${test(49)}})\n`
      const root = repo({ 'src/a.spec.ts': nested(49) })
      run(root, '--write-baseline')
      commitBase(root)

      writeFileSync(join(root, 'src/a.spec.ts'), nested(5) + spelled)
      const result = run(root, '--base', 'HEAD')

      expect(result.status).toBe(1)
      expect(result.output).toContain('over the 50-line limit')
    })

    /**
     * A literal `<dynamic>` title must not reuse the entry of a computed title,
     * or a new long test would pass the base check.
     */
    it('does not let a title spell the placeholder of a dynamic title', () => {
      const dynamic = `it(title, () => {\n${statements(49)}})\n`
      const literal = `it('<dynamic>', () => {\n${statements(49)}})\n`
      const root = repo({ 'src/a.spec.ts': dynamic })
      run(root, '--write-baseline')
      commitBase(root)

      writeFileSync(join(root, 'src/a.spec.ts'), `it(title, () => {})\n${literal}`)
      const result = run(root, '--base', 'HEAD')

      expect(result.status).toBe(1)
      expect(result.output).toContain('over the 50-line limit')
    })

    /**
     * The second `same` displays as `same #2`, like a test literally titled so.
     * Their keys must differ so growth is charged to the right one.
     */
    it('keeps a test titled like an ordinal apart from the second test of that title', () => {
      const long = (title: string, lines: number): string =>
        `  it('${title}', () => {\n${statements(lines)}  })\n`
      const spec = (second: number): string =>
        `describe('Suite', () => {\n${long('same', 49)}${long('same', second)}${long('same #2', 49)}})\n`
      const root = repo({ 'src/a.spec.ts': spec(49) })
      run(root, '--write-baseline')
      commitBase(root)

      writeFileSync(join(root, 'src/a.spec.ts'), spec(90))
      const result = run(root, '--base', 'HEAD')

      expect(result.status).toBe(1)
      expect(result.output).toContain('describe Suite > it same #2 grew from')
    })

    /**
     * Numbering short namesakes would shift ordinals whenever one is added or
     * removed, breaking entries for tests nobody touched.
     */
    it('numbers only the tests over the limit, so a short test with the same title changes nothing', () => {
      const long = (): string => `  it('same', () => {\n${statements(49)}  })\n`
      const short = "  it('same', () => {\n    work()\n  })\n"
      const spec = (body: string): string => `describe('Suite', () => {\n${body}})\n`
      const root = repo({ 'src/a.spec.ts': spec(long() + short + long()) })

      run(root, '--write-baseline')
      const baseline = JSON.parse(
        readFileSync(join(root, 'scripts', 'function-length-baseline.json'), 'utf8')
      ) as { functions: Record<string, number> }
      writeFileSync(join(root, 'src/a.spec.ts'), spec(short + long() + short + long() + short))

      const suite = ['container', 'describe', 'Suite']
      expect(Object.keys(baseline.functions)).toEqual([
        keyOf('src/a.spec.ts', [suite, ['test', 'it', 'same']]),
        keyOf('src/a.spec.ts', [suite, ['test', 'it', 'same']], 2)
      ])
      expect(run(root).status).toBe(0)
    })

    /**
     * Adding a small callback must not renumber the long anonymous one, which would
     * turn an unrelated edit into a new offender.
     */
    it('does not rename a baselined function when a small function is added before it', () => {
      const big = `  return [2].map((v) => {\n${statements(55)}  })\n`
      const before = `function f() {\n  [1].map((v) => v)\n${big}}\n`
      const root = repo({ 'src/a.ts': before })
      run(root, '--write-baseline')

      writeFileSync(
        join(root, 'src/a.ts'),
        `function f() {\n  [0].map((v) => v)\n  [1].map((v) => v)\n${big}}\n`
      )

      expect(run(root).output).toContain('src/a.ts::f grew from')
      expect(run(root).output).not.toContain('<anonymous> #')
    })

    /**
     * Without the class in the key, equally named property arrows would be
     * confused with each other in the baseline and in messages.
     */
    it('keys a class property arrow with its class, so two classes with one member name differ', () => {
      const member = (cls: string): string =>
        `class ${cls} {\n  run = () => {\n${statements(49)}  }\n}\n`

      const result = run(repo({ 'src/a.ts': member('A') + member('B') }))

      expect(result.output).toContain('src/a.ts::A.run spans 51 lines')
      expect(result.output).toContain('src/a.ts::B.run spans 51 lines')
    })

    /**
     * Two long tests may share a title. Each needs its own entry, or one would
     * hide behind the other.
     */
    it('numbers two tests with one title', () => {
      const long = (): string => `  it('same', () => {\n${statements(49)}  })\n`
      const spec = `describe('Suite', () => {\n${long()}${long()}})\n`

      const result = run(repo({ 'src/a.spec.ts': spec }))

      expect(result.output).toContain('it same spans 51 lines')
      expect(result.output).toContain('it same #2 spans 51 lines')
    })
  })

  describe('--scripts', () => {
    const EXTENSIONS = ['mjs', 'cjs', 'js', 'ts'] as const

    /** The key of a top-level function `name` in `path`. */
    const keyIn = (path: string, name: string): string => keyOf(path, [['fn', name]])

    /**
     * The flag is the repository's choice. Without it scripts/ is not read at all, so an oversized
     * function there changes nothing in the result.
     */
    it('leaves scripts/ unread without the flag', () => {
      const files = Object.fromEntries(
        EXTENSIONS.map((ext) => [`scripts/tool.${ext}`, declaration('big', 80)])
      )

      const result = run(repo(files))

      expect(result.status).toBe(0)
      expect(result.output).toContain('No tracked function or test body exceeds 50 lines')
    })

    /**
     * Tooling is written in plain JavaScript as often as in TypeScript, and a gate that read only
     * one of the forms would let the other keep its long functions.
     */
    it.each(EXTENSIONS)('reads a .%s file under scripts/ with the flag and names it', (ext) => {
      const result = run(repo({ [`scripts/tool.${ext}`]: declaration('big', 51) }), '--scripts')

      expect(result.status).toBe(1)
      expect(result.output).toContain(`scripts/tool.${ext}::big spans 51 lines`)
    })

    /**
     * The flag adds a directory and its extensions; it must not widen what src/ and test/ read,
     * or a repository would be judged on files the rule never named.
     */
    it('adds nothing to src/ and test/, and skips a generated directory and other extensions', () => {
      const files = {
        'src/a.mjs': declaration('big', 80),
        'test/b.js': declaration('big', 80),
        'scripts/generated/c.mjs': declaration('big', 80),
        'scripts/notes.md': declaration('big', 80),
        'scripts/data.json': '{}'
      }

      const result = run(repo(files), '--scripts')

      expect(result.status).toBe(0)
    })

    /** A test body in a script is measured like any other, and a describe is still a container. */
    it('measures the test bodies in a .mjs file under scripts/', () => {
      const body = `describe('tool', () => {\n  it('long', () => {\n${statements(49)}  })\n})\n`

      const result = run(repo({ 'scripts/tool.test.mjs': body }), '--scripts')

      expect(result.output).toContain('scripts/tool.test.mjs::')
      expect(result.output).toContain('spans 51 lines')
    })

    /**
     * The entries are the same format in the same file, keyed by path, so the baseline of a
     * repository with the flag passes only with the flag.
     */
    it('passes a script function at its recorded length, and writes and round-trips the entries', () => {
      const root = repo(
        { 'src/ok.ts': declaration('fits', 10), 'scripts/tool.mjs': declaration('big', 60) },
        { [keyIn('scripts/tool.mjs', 'big')]: 60 }
      )

      expect(run(root, '--scripts').status).toBe(0)

      const written = run(root, '--scripts', '--write-baseline')
      const file = JSON.parse(
        readFileSync(join(root, 'scripts', 'function-length-baseline.json'), 'utf8')
      ) as { functions: Record<string, number> }

      expect(written.status).toBe(0)
      expect(file.functions).toEqual({ [keyIn('scripts/tool.mjs', 'big')]: 60 })
      expect(run(root, '--scripts').status).toBe(0)
    })

    /**
     * Without the flag a scripts/ entry would be read as nothing at all, and the baseline would
     * hold a line count for a function the gate never measures.
     */
    it('fails a baseline that names a scripts/ entry when the flag is off, naming the entry', () => {
      const root = repo(
        { 'scripts/tool.mjs': declaration('big', 60) },
        { [keyIn('scripts/tool.mjs', 'big')]: 60 }
      )

      const result = run(root)

      expect(result.status).toBe(1)
      expect(result.output).toContain('scripts/tool.mjs::big is on the baseline')
      expect(result.output).toContain('not read without --scripts')
      expect(result.output).toContain('1 function-length problem(s).')
    })

    /** A plain baseline key is a path, then `::`, then a name; under scripts/ it is refused too. */
    it('refuses a plain path::name baseline entry under scripts/ the same way', () => {
      const root = repo({ 'src/a.ts': declaration('ok', 10) }, { 'scripts/tool.mjs::big': 60 })

      const result = run(root)

      expect(result.status).toBe(1)
      expect(result.output).toContain('scripts/tool.mjs::big is on the baseline')
    })

    /**
     * A repository turns the flag on only with nothing over the limit in scripts/: the base
     * comparison refuses the entry the base did not have, so the flag cannot admit a long
     * function by listing it in the same change.
     */
    it('refuses to turn the flag on with a script function over the limit on the baseline', () => {
      const root = repo({ 'scripts/tool.mjs': declaration('big', 60) })
      commitBase(root)
      writeFileSync(
        join(root, 'scripts', 'function-length-baseline.json'),
        JSON.stringify({ functions: { [keyIn('scripts/tool.mjs', 'big')]: 60 } })
      )

      const result = run(root, '--scripts', '--base', 'HEAD')

      expect(result.status).toBe(1)
      expect(result.output).toContain('scripts/tool.mjs::big is on the baseline')
      expect(result.output).toContain('the base revision does not have it')
    })

    /** With nothing over the limit in scripts/, the same change turns the flag on and passes. */
    it('passes with the flag on and an empty baseline when scripts/ has nothing over the limit', () => {
      const root = repo({ 'scripts/tool.mjs': declaration('fits', 50) })
      commitBase(root)

      const result = run(root, '--scripts', '--base', 'HEAD')

      expect(result.status).toBe(0)
    })
  })
})
