/**
 * @fileoverview Tests for the mutation-directive gate: it has to fail when it cannot check a
 * directive, not only when one is wrong.
 * @layer scripts
 *
 * Each case runs the real command against a throwaway source tree and reads its exit status.
 */

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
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

const SCRIPT = fileURLToPath(new URL('./check-mutation-directives.mjs', import.meta.url))
const PACKAGES = fileURLToPath(new URL('../node_modules', import.meta.url))

const roots = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

/**
 * A temporary tree holding `source` at `path`. The script reads the mutator names from the tree it
 * inspects, so `installed` links this repository's packages into it.
 */
function tree(source, { installed = true, path = 'src/probe.ts' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mutation-directives-'))
  roots.push(root)
  if (installed) symlinkSync(PACKAGES, join(root, 'node_modules'), 'dir')
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, source)
  return root
}

/** `comment` above one statement. */
const above = (comment) => `${comment}\nexport const probe = 1\n`

/** A tree whose `src/probe.ts` carries one directive for `mutators`. */
function project(mutators, options) {
  return tree(above(`// Stryker disable next-line ${mutators}: a reason`), options)
}

/**
 * A tree with stand-in Stryker packages whose mutator module is `mutators`, so a case can choose what
 * the script reads from it.
 */
function projectWithStubStryker(mutators) {
  const root = project('StringLiteral', { installed: false })
  for (const [name, file, source] of [
    ['core', 'index.js', ''],
    ['instrumenter', 'index.js', ''],
    ['instrumenter', 'mutators/index.js', mutators]
  ]) {
    const dir = join(root, 'node_modules', '@stryker-mutator', name)
    mkdirSync(join(dir, 'mutators'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{ "type": "module", "main": "index.js" }')
    writeFileSync(join(dir, file), source)
  }
  return root
}

/** Runs the script with `root` as the working directory. */
function run(root) {
  const result = checked(
    spawnSync(process.execPath, [SCRIPT], {
      ...CHILD_LIMITS,
      cwd: root,
      encoding: 'utf8'
    })
  )
  return { status: result.status, output: result.stdout + result.stderr }
}

// Scenario: a known mutator name with a reason is accepted.
test('passes a directive that names a mutator the installed Stryker has', () => {
  const { status, output } = run(project('StringLiteral'))
  assert.equal(status, 0, output)
  assert.match(output, /All Stryker directives parse and carry their reason\./)
})

// Scenario: an unknown name silences nothing, so the gate fails and prints the accepted ones.
test('fails a directive that names no known mutator, and lists the ones Stryker has', () => {
  const { status, output } = run(project('NoSuchMutator'))
  assert.equal(status, 1)
  assert.match(output, /unknown mutator "NoSuchMutator"/)
  assert.match(output, /Mutators Stryker accepts: .*StringLiteral/)
})

// Scenario: a trailing comma leaves an empty entry in the list.
test('fails a mutator list with a dangling comma', () => {
  const { status, output } = run(project('StringLiteral,'))
  assert.equal(status, 1)
  assert.match(output, /empty entry in the mutator list/)
  assert.match(output, /list the mutators as "A,B", with no comma left dangling/)
})

// Scenario: a tree without Stryker gives no names to check against.
test('fails when the mutator names cannot be loaded', () => {
  const { status, output } = run(project('StringLiteral', { installed: false }))
  assert.equal(status, 1, output)
  assert.match(output, /Cannot find module '@stryker-mutator\/core'/)
})

for (const [shape, source] of [
  ['an empty list', 'export const allMutators = []\n'],
  ['no list', 'export const other = 1\n']
]) {
  // Scenario: an instrumenter yields no names. Without the guard the run would still fail, calling every
  // named mutator unknown (empty list) or with a TypeError (no list); the guard gives the accurate error.
  test(`fails when the instrumenter exports ${shape} of mutators`, () => {
    const { status, output } = run(projectWithStubStryker(source))
    assert.equal(status, 1, output)
    assert.match(output, /exports no mutator names/)
  })
}

for (const mutators of ['all', 'stringliteral', 'StringLiteral, StringLiteral']) {
  // Scenario: the wildcard, a name in other letter case and a list with spaces are all forms Stryker takes.
  test(`passes the mutator list "${mutators}"`, () => {
    const { status, output } = run(project(mutators))
    assert.equal(status, 0, output)
  })
}

for (const comment of [
  '// Stryker disable next-line StringLiteral',
  '// Stryker disable next-line StringLiteral:',
  '// Stryker disable next-line StringLiteral:   ',
  '// Stryker disable StringLiteral'
]) {
  // Scenario: a directive without a colon, or with nothing after it, leaves the report with no reason.
  test(`fails "${comment}" for having no reason`, () => {
    const { status, output } = run(tree(above(comment)))
    assert.equal(status, 1, output)
    assert.match(output, /probe\.ts:1 — no reason/)
  })
}

for (const terminator of ['\r', '\u2028']) {
  // Scenario: TypeScript ends a line comment at "\r" and U+2028 as well as "\n", so the text after one is not
  // on the directive and its reason is blank.
  test(`fails a blank reason before ${JSON.stringify(terminator)}`, () => {
    const comment = `// Stryker disable next-line StringLiteral: ${terminator}text`
    const { status, output } = run(tree(above(comment)))
    assert.equal(status, 1, output)
    assert.match(output, /probe\.ts:1 — no reason/)
  })
}

// Scenario: a reason written after "--" is dropped by Stryker, and the message says where it went.
test('fails a reason written after "--", and names that cause', () => {
  const { status, output } = run(tree(above('// Stryker disable next-line StringLiteral -- why')))
  assert.equal(status, 1, output)
  assert.match(output, /reason written after "--", which Stryker does not read/)
})

// Scenario: a reason that resumes on the next comment line reaches the report cut in half.
test('fails a reason that wraps onto the next line', () => {
  const comment =
    '// Stryker disable next-line StringLiteral: equivalent because\n// the value is unused'
  const { status, output } = run(tree(above(comment)))
  assert.equal(status, 1, output)
  assert.match(output, /probe\.ts:1 — reason continues on the next line/)
  assert.match(output, /keep the whole reason on the directive line/)
})

for (const next of [
  '//the value is unused',
  '// tsconfig leaves it out',
  '// vitest never reads it'
]) {
  // Scenario: the rest of a reason needs no space after "//", and a word that only starts like a tool's name is
  // prose.
  test(`fails a reason carried on by "${next}"`, () => {
    const comment = `// Stryker disable next-line StringLiteral: equivalent because\n${next}`
    const { status, output } = run(tree(above(comment)))
    assert.equal(status, 1, output)
    assert.match(output, /probe\.ts:1 — reason continues on the next line/)
  })
}

for (const next of [
  '// The value is unused.',
  '// eslint-disable-next-line no-console',
  '// prettier-ignore',
  '// @ts-expect-error: probe',
  '// c8 ignore next',
  '// v8 ignore next',
  '// istanbul ignore next',
  '// ts-prune-ignore-next',
  '// biome-ignore lint: probe',
  '// dprint-ignore',
  '// deno-lint-ignore no-console',
  '// esLint-disable-next-line no-console',
  '//#region probe',
  '// #endregion'
]) {
  // Scenario: a new sentence or another tool's directive below a complete reason is not a wrapped reason.
  test(`passes a directive followed by "${next}"`, () => {
    const comment = `// Stryker disable next-line StringLiteral: a reason\n${next}`
    const { status, output } = run(tree(above(comment)))
    assert.equal(status, 0, output)
  })
}

// Scenario: `restore` lifts a rule, so it carries no reason.
test('passes a restore with no reason', () => {
  const { status, output } = run(tree(above('// Stryker restore all')))
  assert.equal(status, 0, output)
})

for (const comment of [
  '// Stryker disabled next-line StringLiteral: a reason',
  '// Stryker: disable next-line StringLiteral',
  '//  Stryker disable next-line StringLiteral: a reason',
  '// Stryker ignore StringLiteral: a reason'
]) {
  // Scenario: a comment Stryker cannot parse is an ordinary comment to it, so the mutant is never ignored.
  test(`fails "${comment}" as a directive Stryker cannot parse`, () => {
    const { status, output } = run(tree(above(comment)))
    assert.equal(status, 1, output)
    assert.match(output, /probe\.ts:1 — not a directive Stryker can parse/)
    assert.match(output, /use "\/\/ Stryker disable next-line <Mutator>: <reason>"/)
  })
}

// Scenario: prose that mentions Stryker without opening the comment with it is not a directive.
test('passes a comment that only mentions Stryker', () => {
  const { status, output } = run(tree(above('// Kept as is: Stryker covers this line.')))
  assert.equal(status, 0, output)
})

// Scenario: a directive inside a block is indented, and is read at its own line like one at the margin.
test('fails an indented directive with no reason, at its line', () => {
  const source = 'function probe() {\n  // Stryker disable next-line StringLiteral\n  return 1\n}\n'
  const { status, output } = run(tree(source))
  assert.equal(status, 1, output)
  assert.match(output, /probe\.ts:2 — no reason/)
})

// Scenario: the rest of an indented reason is indented too.
test('fails an indented reason that wraps onto the next line', () => {
  const source =
    'function probe() {\n  // Stryker disable next-line StringLiteral: equivalent because\n  // the value is unused\n  return 1\n}\n'
  const { status, output } = run(tree(source))
  assert.equal(status, 1, output)
  assert.match(output, /probe\.ts:2 — reason continues on the next line/)
})

// Scenario: one run reports every violation, so a second one is not found only after the first is fixed.
test('reports every violation and counts them', () => {
  const root = tree(above('// Stryker disable next-line StringLiteral'))
  writeFileSync(join(root, 'src', 'other.ts'), above('// Stryker disable StringLiteral'))
  const { status, output } = run(root)
  assert.equal(status, 1, output)
  assert.match(output, /other\.ts:1 — no reason/)
  assert.match(output, /probe\.ts:1 — no reason/)
  assert.match(output, /2 malformed Stryker directive/)
})

// Scenario: a word that only starts with Stryker, such as a product name, does not open a directive.
test('passes a comment that opens with a longer word', () => {
  const { status, output } = run(tree(above('// StrykerJS reads this file.')))
  assert.equal(status, 0, output)
})

/** `comment` after code. */
const trailing = (comment) => `export const a = 1 ${comment}\nexport const probe = 2\n`

const NO_REASON = 'Stryker disable next-line StringLiteral'

for (const [form, source, line] of [
  ['a block comment', above(`/* ${NO_REASON} */`), 1],
  ['a block comment that disables everything', above('/* Stryker disable all */'), 1],
  ['a block comment with nothing after its colon', above('/* Stryker disable all: */'), 1],
  ['a block comment that opens on the line above', above('/*\nStryker disable all\n*/'), 1],
  ['a line comment after code', trailing(`// ${NO_REASON}`), 1],
  ['a block comment after code', trailing('/* Stryker disable StringLiteral */'), 1],
  ['a comment between arguments', above(`probe(/* ${NO_REASON} */ 'x')`), 1],
  ['a comment before a closing brace', `function f() {\n  g()\n  // ${NO_REASON}\n}\n`, 3],
  ['a comment alone in a block', `function f() {\n  /* ${NO_REASON} */\n}\n`, 2],
  ['a comment at the end of the file', `export const a = 1\n// ${NO_REASON}\n`, 2]
]) {
  // Scenario: a directive in any of these places needs its reason too.
  test(`fails ${form} with no reason`, () => {
    const { status, output } = run(tree(source))
    assert.equal(status, 1, output)
    assert.match(output, new RegExp(`probe\\.ts:${line} — no reason`))
    assert.match(output, /1 malformed Stryker directive/)
  })
}

for (const comment of [
  '/** Stryker disable all: a reason */',
  '/*\n * Stryker disable all: a reason\n */',
  '/*\n   Stryker disable all: a reason\n*/'
]) {
  // Scenario: Stryker takes nothing before the word but one whitespace character, so these silence nothing.
  test(`fails ${JSON.stringify(comment)} as one Stryker cannot parse`, () => {
    const { status, output } = run(tree(above(comment)))
    assert.equal(status, 1, output)
    assert.match(output, /probe\.ts:1 — not a directive Stryker can parse/)
  })
}

for (const comment of ['/* Stryker disable */', '/* Stryker restore */']) {
  // Scenario: a block comment with a directive's verb and no mutator list silences or restores nothing.
  test(`fails ${JSON.stringify(comment)} as one Stryker cannot parse`, () => {
    const { status, output } = run(tree(above(comment)))
    assert.equal(status, 1, output)
    assert.match(output, /probe\.ts:1 — not a directive Stryker can parse/)
  })
}

for (const comment of [
  '/* Stryker disable next-line NoSuchMutator: a reason */',
  'probe() // Stryker disable next-line NoSuchMutator: a reason'
]) {
  // Scenario: an unknown name is refused wherever the comment stands.
  test(`fails ${JSON.stringify(comment)} for its unknown mutator`, () => {
    const { status, output } = run(tree(above(comment)))
    assert.equal(status, 1, output)
    assert.match(output, /unknown mutator "NoSuchMutator"/)
  })
}

// Scenario: "--" in a block comment loses the reason as it does in a line comment.
test('names "--" as the cause in a block comment', () => {
  const { status, output } = run(tree(above('/* Stryker disable all -- a reason */')))
  assert.equal(status, 1, output)
  assert.match(output, /reason written after "--"/)
})

// Scenario: Stryker ends a reason at the line break.
test('fails a block comment whose reason wraps', () => {
  const comment = '/* Stryker disable all: equivalent because\n * the value is unused */'
  const { status, output } = run(tree(above(comment)))
  assert.equal(status, 1, output)
  assert.match(output, /probe\.ts:1 — reason continues on the next line/)
})

const HALF = '/* Stryker disable all: equivalent because'

for (const [form, source] of [
  ['closed on its line', above(`${HALF} */\n// the value is unused`)],
  ['closed on the next line', above(`${HALF}\n */\n// the value is unused`)],
  ['after code', trailing(`${HALF} */\n// the value is unused`)],
  ['in a CRLF file', above(`${HALF} */\r\n// the value is unused`)],
  ['above an indented line', above(`${HALF} */\n  // the value is unused`)]
]) {
  // Scenario: a reason carried from a block comment onto a "//" line is cut like any other.
  test(`fails a block comment ${form} whose reason wraps onto a "//" line`, () => {
    const { status, output } = run(tree(source))
    assert.equal(status, 1, output)
    assert.match(output, /probe\.ts:1 — reason continues on the next line/)
  })
}

for (const [form, source] of [
  [
    'a new sentence below it',
    above('/* Stryker disable all: a reason */\n// The value is unused.')
  ],
  [
    'another tool below it',
    above('/* Stryker disable all: a reason */\n// eslint-disable-next-line')
  ],
  ['a comment a blank line away', above(`${HALF} */\n\n// the value is unused`)],
  ['an empty line before it closes', above(`${HALF}\n *\n */\n// the value is unused`)],
  ['a sentence inside it', above(`${HALF}\n * Another sentence. */\n// the value is unused`)],
  ['code after it on its line', above(`probe(${HALF} */ 'x')\n// the next statement`)]
]) {
  // Scenario: only the line the comment closes onto can carry the rest of a reason.
  test(`passes a block comment with ${form}`, () => {
    const { status, output } = run(tree(source))
    assert.equal(status, 0, output)
  })
}

for (const comment of [
  '/* Stryker disable next-line StringLiteral: a reason */',
  '/* Stryker disable next-line StringLiteral: a reason\n */',
  '/* Stryker disable all: a reason.\n * Another sentence. */',
  '/* Stryker disable all: a reason\n * @ts-expect-error */',
  '/* Stryker restore all */',
  '/**\n * Stryker reads this file.\n */',
  '/* Stryker disabled mutants are listed in the report. */',
  '/*Stryker disable all: a reason*/',
  '//Stryker disable next-line StringLiteral: a reason',
  'probe() // Stryker disable next-line StringLiteral: a reason'
]) {
  // Scenario: a whole reason on the first line (with or without a space before the word), a restore and prose
  // about Stryker are accepted.
  test(`passes ${JSON.stringify(comment)}`, () => {
    const { status, output } = run(tree(above(comment)))
    assert.equal(status, 0, output)
  })
}

for (const [place, source, path] of [
  ['a string', "export const s = '// Stryker disable all'\n"],
  [
    'a template literal',
    'export const s = `\n// Stryker disable all\n${1} /* Stryker disable all */`\n'
  ],
  ['a regular expression', 'export const r = /[/]* Stryker disable all */\n'],
  ['JSX text', 'export const e = <p>// Stryker disable all</p>\n', 'src/probe.tsx'],
  [
    'JSX text after an element',
    'export const e = (\n  <p>\n    <br /> /* Stryker disable all */{1} // Stryker disable all\n  </p>\n)\n',
    'src/probe.tsx'
  ]
]) {
  // Scenario: text that only looks like a comment is not one.
  test(`passes the words inside ${place}`, () => {
    const { status, output } = run(tree(source, path ? { path } : {}))
    assert.equal(status, 0, output)
  })
}

// Scenario: a documentation block is one comment, whatever its text spells.
test('passes the words inside a documentation tag', () => {
  const source = '/**\n * @returns // Stryker disable all\n */\nexport const f = () => 1\n'
  const { status, output } = run(tree(source))
  assert.equal(status, 0, output)
})

// Scenario: violations are listed in the order they stand, so the list can be worked from the top.
test('lists the violations of one file from the top', () => {
  const source = `function f() {\n  // ${NO_REASON}\n  g()\n} // ${NO_REASON}\n`
  const { status, output } = run(tree(source))
  assert.equal(status, 1, output)
  assert.match(output, /probe\.ts:2 [^]*probe\.ts:4 /)
})

// Scenario: files are listed in path order, whatever order the directory hands them back in.
test('lists the files in path order', () => {
  const root = tree(above(`// ${NO_REASON}`), { path: 'src/a/z.ts' })
  for (const name of ['a.ts', 'a-b.ts'])
    writeFileSync(join(root, 'src', name), above(`// ${NO_REASON}`))
  const { status, output } = run(root)
  assert.equal(status, 1, output)
  const files = [...output.matchAll(/✖ (\S+):1 /g)].map((m) => m[1])
  assert.deepEqual(files, ['src/a-b.ts', 'src/a.ts', 'src/a/z.ts'])
})

// Scenario: a long list reaches the end through a pipe; exiting at once could cut it short.
test('prints the whole list of a long run before it exits', async () => {
  const count = 3000
  const root = tree(`// ${NO_REASON}\nexport const a = 1\n`.repeat(count))
  const child = spawn(process.execPath, [SCRIPT], { ...CHILD_LIMITS, cwd: root })
  const closed = once(child, 'close')
  // Read nothing for a while, so the pipe fills the way it does in front of a slow reader. The readers are
  // attached now and paused, not attached after the pause: when a child exits, Node discards what a stream
  // with no reader holds, so a run that failed early would leave no output to say why.
  let output = ''
  const streams = [child.stdout, child.stderr]
  for (const stream of streams) {
    stream.setEncoding('utf8').on('data', (chunk) => (output += chunk))
    stream.pause()
  }
  await new Promise((resolve) => setTimeout(resolve, 1500))
  for (const stream of streams) stream.resume()
  const [status] = await closed
  const start = output.slice(0, 600)
  assert.equal(status, 1, start)
  assert.equal([...output.matchAll(/— no reason/g)].length, count, start)
  assert.match(output, new RegExp(`\\n${count} malformed Stryker directive`))
})

// Scenario: a directive with no reason is reported once, even when a lowercase comment follows it.
test('reports a missing reason alone, not also as a wrapped one', () => {
  const { status, output } = run(tree(above(`// ${NO_REASON}\n// the value is unused`)))
  assert.equal(status, 1, output)
  assert.match(output, /probe\.ts:1 — no reason/)
  assert.doesNotMatch(output, /continues on the next line/)
  assert.match(output, /\n1 malformed Stryker directive/)
})

// Scenario: one directive with two faults reports both, each with the hint that fixes it.
test('reports every fault of one directive, each with its hint', () => {
  const { status, output } = run(tree(above('// Stryker disable next-line NoSuchMutator')))
  assert.equal(status, 1, output)
  assert.match(
    output,
    /probe\.ts:1 — unknown mutator "NoSuchMutator"[^\n]*\n {2}the names Stryker accepts are listed once below\n/
  )
  assert.match(output, /probe\.ts:1 — no reason[^\n]*\n {2}put the reason after a colon/)
  assert.match(output, /\n2 malformed Stryker directive/)
})

// Scenario: a directive in the braces of a JSX child is a real comment.
test('fails a directive in a JSX expression', () => {
  const source = `export const e = (\n  <p>\n    {/* ${NO_REASON} */}\n  </p>\n)\n`
  const { status, output } = run(tree(source, { path: 'src/probe.tsx' }))
  assert.equal(status, 1, output)
  assert.match(output, /probe\.tsx:3 — no reason/)
})

for (const path of ['src/deep/er/probe.ts', 'src/probe.tsx']) {
  // Scenario: production source in a subdirectory, or in a .tsx file, is read too.
  test(`reads ${path}`, () => {
    const { status, output } = run(
      tree(above('// Stryker disable next-line StringLiteral'), { path })
    )
    assert.equal(status, 1, output)
    assert.match(output, /probe\.tsx?:1 — no reason/)
  })
}

for (const path of ['src/probe.spec.ts', 'src/probe.test.tsx', 'src/probe.d.ts', 'src/probe.md']) {
  // Scenario: specs, declarations and files that are not TypeScript are not mutated, so their comments are not read.
  test(`leaves ${path} unread`, () => {
    const { status, output } = run(
      tree(above('// Stryker disable next-line StringLiteral'), { path })
    )
    assert.equal(status, 0, output)
  })
}
