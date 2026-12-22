/**
 * @fileoverview Boot gate for specs: fails when a tracked spec boots Nest through `NestFactory` without
 * `abortOnError: false` in an options object written at the call.
 * @layer scripts
 *
 * With the default, a provider that throws while the application initialises ends the process with exit code 1
 * instead of rejecting the call (measured on `create` and `createApplicationContext` of @nestjs/core 11.2.11). A
 * test runner then loses its worker rather than failing the test.
 *
 * The check reads the syntax tree and accepts only what the source shows: the options argument is an object literal
 * whose `abortOnError` is the literal `false`, with no spread or computed key after it. That argument is the second,
 * or the third of `create` after a second argument written as a name, a member, a `new` or a call, which is taken to
 * be an HTTP adapter. Options held in a variable are written `{ ...options, abortOnError: false }`.
 *
 * Read: tracked `*.spec.ts`, `*.test.ts` and `*-spec.ts` files (and `.tsx`) under `src/` or `test/`; the
 * `create`, `createApplicationContext` and `createMicroservice` calls on `NestFactory`, or on the name an import
 * or a destructuring gives it. Not read: a helper or fixture file that boots, a boot method held in a variable
 * and called later, a testing module's `createNestApplication`. Known limit: an alias made by plain assignment is
 * not followed, so `const f = NestFactory; f.create(App)` passes unseen.
 *
 * Usage: node scripts/check-abort-on-error.mjs [--root <dir>]
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import ts from 'typescript'

/**
 * Limits on every child process. A hung one is killed outright, since a child can ignore
 * SIGTERM. A synchronous call then fails with ETIMEDOUT; an asynchronous `spawn` closes with a null
 * code and the signal SIGKILL, and emits no error.
 */
const CHILD_LIMITS = { timeout: 30_000, killSignal: 'SIGKILL' }

const SPEC = /^(?:src|test)\/.*[.-](?:spec|test)\.tsx?$/
const BOOTS = new Set(['create', 'createApplicationContext', 'createMicroservice'])
const OPTION = 'abortOnError'

/** The expression without the parentheses and the type-only wrappers around it. */
function unwrap(node) {
  const wrapper =
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node)
  return wrapper ? unwrap(node.expression) : node
}

/** The names a destructuring assignment gives to `NestFactory`, at any depth of its pattern. */
function assignedAliases(pattern, names) {
  if (ts.isPropertyAssignment(pattern) && pattern.name.text === 'NestFactory') {
    const value = pattern.initializer
    const target = ts.isBinaryExpression(value) ? value.left : value
    if (ts.isIdentifier(target)) names.add(target.text)
  }
  ts.forEachChild(pattern, (child) => assignedAliases(child, names))
}

/** The names a file gives to `NestFactory`: its own, and every import or destructuring alias of it. */
function factoryNames(file) {
  const names = new Set(['NestFactory'])
  const visit = (node) => {
    const bound = ts.isImportSpecifier(node) || ts.isBindingElement(node)
    if (bound && node.propertyName?.text === 'NestFactory') names.add(node.name.text)
    // A destructuring assignment, `({ NestFactory: Factory } = core)`, parses as a literal on the left.
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const pattern = node.left
      if (ts.isObjectLiteralExpression(pattern) || ts.isArrayLiteralExpression(pattern)) {
        assignedAliases(pattern, names)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return names
}

/** The member a property or element access names, when the source states it. */
function member(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text
  }
  return null
}

/** The boot method a call names on `NestFactory`, or null. */
function bootMethod(call, names) {
  const callee = unwrap(call.expression)
  const method = member(callee)
  if (method === null || !BOOTS.has(method)) return null
  const object = unwrap(callee.expression)
  const factory = ts.isIdentifier(object)
    ? names.has(object.text)
    : member(object) === 'NestFactory'
  return factory ? method : null
}

/** Whether the object literal ends up with `abortOnError` set to the literal `false`. */
function turnsAbortOff(literal) {
  let off = false
  for (const property of literal.properties) {
    const name = property.name
    // A spread or a computed key can set the option again, to anything.
    if (name === undefined || ts.isComputedPropertyName(name)) off = false
    else if (name.text === OPTION) {
      off =
        ts.isPropertyAssignment(property) &&
        unwrap(property.initializer).kind === ts.SyntaxKind.FalseKeyword
    }
  }
  return off
}

/**
 * Whether an argument is written as something that can hold an HTTP adapter: a name, a member, a `new` or a call,
 * awaited or not. A literal or any other expression is refused, because Nest would read the options from it.
 */
function canBeAdapter(argument) {
  const value = unwrap(argument)
  if (ts.isAwaitExpression(value)) return canBeAdapter(value.expression)
  if (ts.isIdentifier(value)) return value.text !== 'undefined'
  return (
    ts.isNewExpression(value) ||
    ts.isCallExpression(value) ||
    ts.isPropertyAccessExpression(value) ||
    ts.isElementAccessExpression(value)
  )
}

/** Whether a boot call shows, in its own text, that a failed initialisation rejects. */
function rejectsOnFailure(call, method) {
  const args = call.arguments
  if (args.some((argument) => ts.isSpreadElement(argument))) return false
  const afterAdapter = method === 'create' && args.length === 3 && canBeAdapter(args[1])
  if (args.length !== 2 && !afterAdapter) return false
  const options = unwrap(args[args.length - 1])
  return ts.isObjectLiteralExpression(options) && turnsAbortOff(options)
}

/**
 * The boot calls of one source text, and those among them that do not turn the abort off.
 *
 * @param {string} path The file's path, which picks the TypeScript or TSX grammar.
 * @param {string} text The source.
 * @returns {{boots: number, problems: {line: number, method: string}[]}}
 */
export function checkText(path, text) {
  const kind = path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind)
  const names = factoryNames(file)
  const problems = []
  let boots = 0
  const visit = (node) => {
    const method = ts.isCallExpression(node) ? bootMethod(node, names) : null
    if (method !== null) {
      boots += 1
      if (!rejectsOnFailure(node, method)) {
        const { line } = file.getLineAndCharacterOfPosition(node.getStart(file))
        problems.push({ line: line + 1, method })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return { boots, problems }
}

/** Tracked spec files that are still in the working tree. */
function trackedSpecs(root) {
  const listing = execFileSync('git', ['ls-files', '-z'], {
    ...CHILD_LIMITS,
    cwd: root,
    encoding: 'utf8'
  })
  return listing.split('\0').filter((path) => SPEC.test(path) && existsSync(join(root, path)))
}

function main(argv) {
  if (argv.length > 0 && (argv.length !== 2 || argv[0] !== '--root')) {
    console.error('Usage: node scripts/check-abort-on-error.mjs [--root <dir>]')
    return 2
  }
  const root = resolve(argv[1] ?? process.cwd())
  const specs = trackedSpecs(root)
  // No spec at all means the wrong directory or a layout this does not read, never a clean result.
  if (specs.length === 0) {
    console.error(`✖ No tracked spec under src/ or test/ in ${root}.`)
    return 1
  }
  let boots = 0
  let failed = 0
  for (const path of specs) {
    const result = checkText(path, readFileSync(join(root, path), 'utf8'))
    boots += result.boots
    for (const { line, method } of result.problems) {
      failed += 1
      console.error(
        `✖ ${path}:${line} NestFactory.${method} does not show ${OPTION}: false in its options.`
      )
    }
  }
  if (failed > 0) {
    console.error(`\n${failed} boot call(s) of ${boots}. Pass { ${OPTION}: false } at the call.`)
    return 1
  }
  console.log(`${boots} boot call(s) in ${specs.length} spec file(s), each with ${OPTION}: false.`)
  return 0
}

// The real path, so that running the script through a linked directory still runs it.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2))
}
