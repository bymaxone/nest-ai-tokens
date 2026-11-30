/**
 * @fileoverview Mutation-directive gate — proves every Stryker directive comment in the
 * production source is one Stryker actually parses, and that it carries the reason
 * that makes the mutation score an accounting rather than a number.
 * @layer scripts
 *
 * Stryker reads its directives with a single regular expression:
 *
 *     /^\s?Stryker (disable|restore)(?: (next-line))? ([a-zA-Z, ]+)(?::(.+)?)?/
 *
 * It applies it to the text of a comment of either kind:
 * on its own line, after code, between two arguments. So this gate reads every comment,
 * found by parsing the file, which leaves a string or JSX text that spells one alone.
 * That includes one before a closing brace or at the end of a file, which Stryker never
 * reaches: it silences nothing, and is held to the same grammar.
 *
 * Two properties of it are easy to violate and impossible to notice:
 *
 * - The mutator list accepts letters, commas and spaces only, and the reason is
 *   captured **only** after a colon. Written `Mutator -- reason`, the directive still
 *   silences the mutant, but the reason is dropped and the report shows Stryker's
 *   fallback text, `Ignored using a comment`. The justification stays in the source
 *   and never reaches the reader of the report.
 * - The reason ends at the end of the line. Wrapped onto a second line of a block comment,
 *   or onto a following `//` line, the report keeps a truncated half-sentence. Detecting
 *   that wrap is a judgement about prose, so it is deliberately narrow: it fires only on text
 *   that resumes mid-sentence and belongs to no other tool. A sentence that opens on its own,
 *   and an `eslint-disable`/`@ts-expect-error` under the directive, are left alone — a gate
 *   that fails the build on a legitimate adjacent comment would be worse than the miss.
 *
 * An unknown mutator name is worse than either: the rule matches nothing, so the
 * mutant is never ignored at all. Stryker only warns about that while a mutation run
 * is happening, and the shared CI workflows start none on a pull request — too late
 * to block the change.
 *
 * The mutator list is read from the installed Stryker. It lives behind an internal
 * path, and a failure to load it fails the gate: without the list a directive that
 * silences nothing would pass.
 *
 * The list is version-specific and is read from the Stryker installed in the tree under
 * inspection. Instrumenter releases add and rename mutators, so the same directive can be
 * valid in one repository and silence nothing in another; only that tree's own Stryker
 * can say which.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import ts from 'typescript'

/** The directive grammar, copied from Stryker's own `DirectiveBookkeeper`. */
const DIRECTIVE_RE = /^\s?Stryker (disable|restore)(?: (next-line))? ([a-zA-Z, ]+)(?::(.+)?)?/

/** A line comment that opens with the word, including the malformed ones the regex above rejects. */
const LINE_ATTEMPT_RE = /^\s*Stryker\b/

/**
 * A block comment that tries to be a directive. It asks for the verb, because a documentation
 * block may well open a sentence with the tool's name.
 */
const BLOCK_ATTEMPT_RE = /^[\s*]*Stryker\s+(?:disable|restore)\b/

/** Wildcard accepted by Stryker in place of a mutator name. */
const WILDCARD = 'all'

/**
 * A reason wrapped onto a second line resumes mid-sentence, so it starts lowercase.
 * A comment that opens a new sentence is a comment of its own, not a lost fragment.
 */
const CONTINUATION_RE = /^\/\/\s*[a-z]/

/**
 * Another tool's directive on the following line is that tool's business, not a wrapped
 * reason — several of them start lowercase and would otherwise read as one.
 */
const TOOL_DIRECTIVE_RE =
  /^\/\/\s*(?:@?(?:ts|eslint|prettier|biome|dprint|deno|c8|v8|istanbul|stryker|webpack|vite)\b|#(?:region|endregion)\b)/i

/**
 * Resolves the mutator names the installed Stryker knows about.
 *
 * @returns {Promise<readonly string[]>} The names.
 * @throws {Error} When the internal module cannot be loaded or exports no mutator.
 */
async function loadMutatorNames() {
  // Resolved from the tree being inspected, not from this file. The two differ the
  // moment the script is run against another checkout, and then the mutator list
  // comes from the wrong Stryker: a directive naming a mutator its own Stryker has
  // and this one does not is reported as silencing nothing, which is a false
  // positive of the most expensive kind -- acting on it deletes a working directive.
  const require = createRequire(join(process.cwd(), 'package.json'))
  // The instrumenter is a transitive dependency, so under pnpm's strict layout it is
  // reachable from `core`'s own directory rather than from this package's root. `paths`
  // entries are directories to start the `node_modules` walk from, hence the `dirname`.
  const core = dirname(require.resolve('@stryker-mutator/core'))
  const entry = require.resolve('@stryker-mutator/instrumenter', { paths: [core] })
  const mutators = join(dirname(entry), 'mutators', 'index.js')
  const module = await import(pathToFileURL(mutators).href)
  const names = module.allMutators?.map((/** @type {{ name: string }} */ m) => m.name)
  if (!Array.isArray(names) || names.length === 0) {
    throw new Error('The installed Stryker instrumenter exports no mutator names.')
  }
  return names
}

/**
 * Lists every TypeScript source file under a directory.
 *
 * @param {string} dir Directory to walk, relative to the current working directory.
 * @returns {string[]} Paths in the same form as `dir` — relative to the cwd, not absolute —
 *   sorted so the output is stable, and reported as-is so a reader can open them directly.
 */
function sourceFiles(dir) {
  /** @type {string[]} */
  const found = []
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) found.push(...sourceFiles(path))
    else if (/\.tsx?$/.test(entry) && !/\.(spec|test|d)\.tsx?$/.test(entry)) found.push(path)
  }
  return found.sort()
}

/**
 * Lists the comments of a file in the order they stand.
 *
 * @param {string} file Path, which decides whether the text is read as TSX.
 * @param {string} text The file's content.
 * @returns {Array<{ line: number, block: boolean, value: string, after: string }>} Each comment
 *   with its first line, its text without delimiters and the source that follows it.
 */
function comments(file, text) {
  const kind = file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind)
  /** @type {Map<number, import('typescript').CommentRange>} */
  const ranges = new Map()
  /** @type {import('typescript').Node[]} */
  const jsxTexts = []

  const visit = (/** @type {import('typescript').Node} */ node) => {
    // JSX text may spell a comment: its span is set aside, since a neighbouring token's scan reaches into it.
    if (node.kind === ts.SyntaxKind.JsxText) jsxTexts.push(node)
    // A documentation node lies inside a comment already found.
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode)
      return
    const found = [
      ...(ts.getLeadingCommentRanges(text, node.pos) ?? []),
      ...(ts.getTrailingCommentRanges(text, node.end) ?? [])
    ]
    for (const range of found) ranges.set(range.pos, range)
    node.getChildren(source).forEach(visit)
  }
  visit(source)

  return [...ranges.values()]
    .filter(({ pos }) => !jsxTexts.some((spelt) => pos >= spelt.pos && pos < spelt.end))
    .sort((a, b) => a.pos - b.pos)
    .map(({ pos, end, kind: type }) => {
      const block = type === ts.SyntaxKind.MultiLineCommentTrivia
      return {
        line: source.getLineAndCharacterOfPosition(pos).line + 1,
        block,
        value: text.slice(pos + 2, block ? end - 2 : end),
        after: text.slice(end)
      }
    })
}

/**
 * Reports the entries of a directive's mutator list that name no mutator.
 *
 * @param {string} mutators The list as written.
 * @param {ReadonlySet<string>} knownMutators Lowercased mutator names Stryker accepts.
 *   A set, so the lookup does not rescan the list per directive.
 * @returns {Array<{ problem: string, hint: string }>} Violations found.
 */
function mutatorProblems(mutators, knownMutators) {
  const problems = []

  for (const mutator of mutators.split(',').map((name) => name.trim())) {
    if (mutator === '') {
      problems.push({
        problem: 'empty entry in the mutator list — a stray or trailing comma',
        hint: 'list the mutators as "A,B", with no comma left dangling'
      })
      continue
    }
    if (mutator === WILDCARD) continue
    if (!knownMutators.has(mutator.toLowerCase())) {
      problems.push({
        problem: `unknown mutator "${mutator}" — this directive silences nothing`,
        hint: 'the names Stryker accepts are listed once below'
      })
    }
  }

  return problems
}

/**
 * Finds what may carry on the reason of a block comment: its own next line or, when the comment
 * closes right there, the line below it.
 *
 * @param {string} rest The part of the comment Stryker does not read.
 * @param {string} after The source that follows the comment.
 * @returns {string} That line, written as a `//` comment when it stands inside the block.
 */
function belowBlock(rest, after) {
  const lines = rest.split('\n')
  const inside = lines[1]?.replace(/^\s*\*?/, '') ?? ''
  // A line of text, or an empty one before the close, ends the matter inside the comment.
  if (inside.trim() !== '' || lines.length > 2) return `//${inside}`
  const [sameLine, below = ''] = after.split('\n')
  return sameLine.trim() === '' ? below.trim() : ''
}

/**
 * Tells whether a reason runs on past the directive line: further down the same block comment,
 * or on the next line.
 *
 * @param {{ block: boolean, value: string, after: string }} comment The directive's comment.
 * @param {number} read Length of the part of the comment Stryker reads.
 * @returns {boolean} Whether what follows reads as the rest of the reason.
 */
function reasonWraps({ block, value, after }, read) {
  const next = block ? belowBlock(value.slice(read), after) : (after.split('\n')[1]?.trim() ?? '')
  return CONTINUATION_RE.test(next) && !TOOL_DIRECTIVE_RE.test(next)
}

/**
 * Collects the violations of one comment that tries to be a directive.
 *
 * @param {{ block: boolean, value: string, after: string }} comment The comment.
 * @param {ReadonlySet<string>} knownMutators Lowercased mutator names Stryker accepts.
 * @returns {Array<{ problem: string, hint: string }>} Violations found.
 */
function directiveProblems(comment, knownMutators) {
  const match = DIRECTIVE_RE.exec(comment.value)

  if (!match) {
    return [
      {
        problem: 'not a directive Stryker can parse — it is an ordinary comment',
        hint: 'use "// Stryker disable next-line <Mutator>: <reason>"'
      }
    ]
  }

  const [read, kind, , mutators, reason] = match
  const problems = mutatorProblems(mutators, knownMutators)

  // A `restore` carries no reason by design: it lifts a rule rather than justifying one.
  if (kind === 'restore') return problems

  if (!reason?.trim()) {
    problems.push({
      problem: comment.value.includes(' -- ')
        ? 'reason written after "--", which Stryker does not read — the report will say "Ignored using a comment"'
        : 'no reason — the report will say "Ignored using a comment"',
      hint: 'put the reason after a colon: "<Mutator>: <why the mutant is equivalent>"'
    })
  } else if (reasonWraps(comment, read.length)) {
    problems.push({
      problem: 'reason continues on the next line, so the report keeps only this fragment',
      hint: 'keep the whole reason on the directive line'
    })
  }

  return problems
}

/**
 * Collects every grammar violation in one file.
 *
 * @param {string} file Path to inspect.
 * @param {ReadonlySet<string>} knownMutators Lowercased mutator names Stryker accepts.
 * @returns {Array<{ file: string, line: number, problem: string, hint: string }>} Violations found.
 */
function inspect(file, knownMutators) {
  return comments(file, readFileSync(file, 'utf8'))
    .filter(({ block, value }) => (block ? BLOCK_ATTEMPT_RE : LINE_ATTEMPT_RE).test(value))
    .flatMap((comment) =>
      directiveProblems(comment, knownMutators).map((found) => ({
        file,
        line: comment.line,
        ...found
      }))
    )
}

const mutatorNames = await loadMutatorNames()
const knownMutators = new Set(mutatorNames.map((name) => name.toLowerCase()))

const problems = sourceFiles('src').flatMap((file) => inspect(file, knownMutators))

if (problems.length > 0) {
  for (const { file, line, problem, hint } of problems) {
    console.error(`✖ ${file}:${line} — ${problem}`)
    console.error(`  ${hint}`)
  }
  if (problems.some(({ problem }) => problem.startsWith('unknown mutator'))) {
    console.error(`\nMutators Stryker accepts: ${mutatorNames.join(', ')}`)
  }
  console.error(`\n${problems.length} malformed Stryker directive(s).`)
  // Not `process.exit`: where stderr is a pipe written asynchronously (on macOS, measured), exiting
  // at once can cut the list short. Setting the code lets Node finish writing first.
  process.exitCode = 1
} else {
  console.log('All Stryker directives parse and carry their reason.')
}
