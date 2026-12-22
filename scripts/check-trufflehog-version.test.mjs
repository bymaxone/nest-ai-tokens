/**
 * @fileoverview Tests of the TruffleHog version guard: which step shapes it reads, that a pin and `with.version`
 * that disagree fail, and that anything it cannot read fails too, with the command run on real directories.
 * @layer scripts
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkText } from './check-trufflehog-version.mjs'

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

const SCRIPT = fileURLToPath(new URL('./check-trufflehog-version.mjs', import.meta.url))
const SHA = '4ef51f69ca6347aaa76a5e64a87eac9c0c909f71'
const PIN = `uses: trufflesecurity/trufflehog@${SHA} # v3.100.1`
const roots = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const job = (...steps) => ['jobs:', '  scan:', '    steps:', ...steps, ''].join('\n')
const step = (...with_) => job('      - name: Scan', `        ${PIN}`, ...with_)
const messages = (text) => checkText(text).problems.map((problem) => problem.message)

function repository(files) {
  const root = mkdtempSync(join(tmpdir(), 'trufflehog-'))
  roots.push(root)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, dirname(path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

const cli = (root) =>
  checked(spawnSync(process.execPath, [SCRIPT, root], { ...CHILD_LIMITS, encoding: 'utf8' }))

describe('a step that agrees', () => {
  const agreeing = {
    'plain value': step('        with:', '          version: 3.100.1'),
    'quoted value with a comment': step('        with:', '          version: "3.100.1" # keep'),
    'other inputs and comments around it': step(
      '        # the image tag',
      '        with: # inputs',
      '          extra_args: --only-verified',
      "          version: '3.100.1'"
    ),
    '`uses` on the dash line': job(`      - ${PIN}`, '        with:', '          version: 3.100.1'),
    '`with` before `uses`': job('      - with:', '          version: 3.100.1', `        ${PIN}`),
    'comments at any indentation': step(
      '# outdented',
      '        with:',
      '              # deeper',
      '          version: 3.100.1'
    ),
    'the action name in another case': job(
      `      - uses: TruffleSecurity/TruffleHog@${SHA} # v3.100.1`,
      '        with:',
      '          version: 3.100.1'
    )
  }
  for (const [name, text] of Object.entries(agreeing)) {
    /**
     * Each row is a valid way to write a step whose pin and `with.version` agree.
     * Rejecting one would fail a workflow that runs the pinned release.
     */
    it(name, () => assert.deepEqual(checkText(text), { steps: 1, problems: [] }))
  }
})

describe('a step that fails', () => {
  /**
   * A SHA bump that leaves the input behind runs the old scanner; the message shows
   * both versions and explains how that happens.
   */
  it('names the half-done Dependabot bump when with.version is stale', () => {
    const [message] = messages(step('        with:', '          version: 3.100.0'))
    assert.match(message, /pin says v3\.100\.1 but the step has `with\.version: 3\.100\.0`/)
    assert.match(
      message,
      /Dependabot SHA bump moves the pin comment and leaves `with\.version` as it was/
    )
  })

  const unread = {
    'no with block': step(),
    'no version input': step('        with:', '          extra_args: --only-verified'),
    'a flow mapping': step('        with: { version: 3.100.1 }'),
    'a version nested deeper': step(
      '        with:',
      '          other:',
      '            version: 3.100.1'
    ),
    'a version under env': step('        env:', '          version: 3.100.1'),
    'a version in the next step': job(
      `      - ${PIN}`,
      '      - with:',
      '          version: 3.100.1'
    ),
    'a version in the previous step': job(
      '      - with:',
      '          version: 3.100.1',
      `      - ${PIN}`
    ),
    'a version after the job ends': `${step()}  other:\n    with:\n      version: 3.100.1\n`,
    'a `with` of a later step that opens on another key': step(
      '      - name: Next',
      '        with:',
      '          version: 3.100.1'
    ),
    'a version under the key that follows `with`': step(
      '        with:',
      '          a: b',
      '        env:',
      '          version: 3.100.1'
    ),
    'a `with` nested under another key': step(
      '        env:',
      '          with:',
      '            version: 3.100.1'
    )
  }
  for (const [name, text] of Object.entries(unread)) {
    /**
     * Each row has no `with.version` that belongs to this step in a readable place.
     * Taking one from elsewhere would pass a step whose scanner version is not fixed by it.
     */
    it(name, () => assert.match(messages(text).join(), /has no readable `with\.version`/))
  }

  /** The input is used as the image tag, so the pin comment's `v` must not be copied into it. */
  it('does not accept a leading v, which is not the image tag', () => {
    assert.match(
      messages(step('        with:', '          version: v3.100.1')).join(),
      /`with\.version: v3\.100\.1`/
    )
  })

  /** Without the comment there is no release to compare against, so the step cannot pass. */
  it('fails on a pin without a release comment, whatever the input says', () => {
    const text = job(
      `      - uses: trufflesecurity/trufflehog@${SHA}`,
      '        with:',
      '          version: 3.100.1'
    )
    assert.match(messages(text).join(), /does not end in `# vX\.Y\.Z`/)
  })

  /** A first failure must not hide later ones, and each report must lead to its own step. */
  it('reports every step, each at its own line', () => {
    const text = job(
      `      - ${PIN}`,
      `      - uses: 'TruffleSecurity/TruffleHog@${SHA}' # v3.100.1`
    )
    assert.deepEqual(
      checkText(text).problems.map((problem) => problem.line),
      [4, 5]
    )
  })

  const otherForms = {
    'a flow mapping step': `      - { uses: trufflesecurity/trufflehog@${SHA}, with: { version: 3.100.0 } }`,
    'a value on the line after `uses`': `      - uses: >-\n          trufflesecurity/trufflehog@${SHA}`,
    'a quoted key': `      - "uses": trufflesecurity/trufflehog@${SHA} # v3.100.1`
  }
  for (const [name, line] of Object.entries(otherForms)) {
    /**
     * Each row names the action in a form the check cannot parse.
     * It must be counted and failed, not skipped because another step in the file is fine.
     */
    it(`fails on ${name}, even beside a step that agrees`, () => {
      const text = `${step('        with:', '          version: 3.100.1')}${line}\n`
      assert.equal(checkText(text).steps, 2)
      assert.match(messages(text).join(), /a form this check cannot read/)
    })
  }

  const bare = (dash, ...with_) =>
    job(
      '      - uses: other/action@v1',
      '        with:',
      '          version: 3.100.1',
      dash,
      `        ${PIN}`,
      ...with_
    )
  for (const dash of ['      -', '      -   ', '      - # scan', '      -\t']) {
    /**
     * A dash alone on its line still opens the step: its own `with` is read,
     * and the `with` of the step before is never borrowed.
     */
    it(`reads only its own step when the step opens with ${JSON.stringify(dash)}`, () => {
      assert.match(
        messages(bare(dash, '        with:', '          version: 3.100.0')).join(),
        /with\.version: 3\.100\.0/
      )
      assert.match(messages(bare(dash)).join(), /has no readable `with\.version`/)
      assert.deepEqual(messages(bare(dash, '        with:', '          version: 3.100.1')), [])
    })
  }

  /** A bare dash also ends a step, or the next step's input would satisfy this pin. */
  it('does not read the `with` of a following step opened by a bare dash', () => {
    const text = job(
      `      - ${PIN}`,
      '      -',
      '        uses: other/action@v1',
      '        with:',
      '          version: 3.100.1'
    )
    assert.match(messages(text).join(), /has no readable `with\.version`/)
  })

  /**
   * When the start of the step cannot be found, the check fails instead of guessing
   * which keys belong to it.
   */
  it('fails when the lines above the step hold no dash that opens it', () => {
    const text = job(
      '      - uses: other/action@v1',
      '      ? odd',
      `        ${PIN}`,
      '        with:',
      '          version: 3.100.1'
    )
    assert.match(messages(text).join(), /has no readable `with\.version`/)
  })

  const glued = {
    'a `#` glued to a plain version': ['          version: 3.100.1#typo'],
    'a `#` glued to a quoted version': ['          version: "3.100.1"#typo'],
    'a version continued on a deeper line': ['          version: 3.100.1', '            -rc1'],
    'a colon with no space after it': ['          version:3.100.1'],
    'a `#` glued to `with:`': null
  }
  for (const [name, lines] of Object.entries(glued)) {
    /**
     * Each row only looks like it sets the version, while YAML reads something else or nothing.
     * Accepting it would pass a step that does not name the pinned image tag.
     */
    it(`reads no version from ${name}`, () => {
      const text = lines
        ? step('        with:', ...lines)
        : step('        with:#x', '          version: 3.100.1')
      assert.match(messages(text).join(), /has no readable `with\.version`/)
    })
  }

  /** A `#` with no space before it is part of the value, not a comment naming the release. */
  it('reads no pin from a `#` glued to the `uses:` value', () => {
    const text = job(
      `      - ${PIN.replace(' # ', '# ')}`,
      '        with:',
      '          version: 3.100.1'
    )
    assert.match(messages(text).join(), /does not end in `# vX\.Y\.Z`/)
  })

  /** Trailing whitespace, a tabbed comment or a later input must not cause a false failure. */
  it('reads a version followed by blanks or a tabbed comment, and the keys after it', () => {
    for (const line of ['          version: 3.100.1   ', '          version: 3.100.1\t# keep'])
      assert.deepEqual(
        messages(step('        with:', line, '          extra_args: --results=verified')),
        []
      )
  })

  /** A disabled step runs nothing, so it must not be counted as a checked step. */
  it('ignores a commented-out step', () => {
    assert.equal(checkText(job(`      # - ${PIN}`)).steps, 0)
  })
})

describe('the command', () => {
  const good = step('        with:', '          version: 3.100.1')

  /**
   * Both workflows and nested composite actions are read; skipping either would leave
   * steps unchecked.
   */
  it('exits 0 and counts the steps of workflows and composite actions', () => {
    const result = cli(
      repository({ '.github/workflows/ci.yml': good, '.github/actions/a/b/action.yaml': good })
    )
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^2 TruffleHog step/)
  })

  // A skipped run exits 0, so a spelling that does not run the script passes the gate.
  it('runs when its path goes through a symlink', () => {
    const root = repository({ '.github/workflows/ci.yml': step() })
    symlinkSync(dirname(SCRIPT), join(root, 'linked'), 'dir')
    const linked = join(root, 'linked', 'check-trufflehog-version.mjs')
    const result = checked(
      spawnSync(process.execPath, [linked, root], {
        ...CHILD_LIMITS,
        encoding: 'utf8'
      })
    )
    assert.equal(result.status, 1)
    assert.match(result.stderr, /^\.github\/workflows\/ci\.yml:5: /)
  })

  /** Importing `checkText` must not run the check, which would print or set an exit status. */
  it('does not run when it is only imported', () => {
    const importer = `await import(${JSON.stringify(new URL('./check-trufflehog-version.mjs', import.meta.url).href)})`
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

  /** A failing tree must fail the job and say where, including in a `.yaml` file. */
  it('exits 1 and names the file and line', () => {
    const result = cli(repository({ '.github/workflows/ci.yaml': step() }))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /^\.github\/workflows\/ci\.yaml:5: /)
  })

  /** An empty tree, or one whose only step sits in a file that is not read, verified nothing. */
  it('exits 1 when there is no step to check, so a moved workflow does not pass', () => {
    for (const files of [
      {},
      { '.github/workflows/ci.yml': 'on: push\n', '.github/workflows/notes.md': good }
    ]) {
      const result = cli(repository(files))
      assert.equal(result.status, 1)
      assert.match(result.stderr, /No step uses/)
    }
  })
})
