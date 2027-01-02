/**
 * @fileoverview Policy gate for the admin reads: fails when a source file of `src/admin/` calls a method that writes through a store
 * or a service of the library. It is a source scan that keeps an ordinary mistake out of a read path; it is not a proof that no write
 * can happen, since a call made through an alias, a destructured name or a computed key is not seen.
 * @layer scripts
 *
 * Read: tracked `*.ts` files under `src/admin/` that are not specs. The reads may call no writing method. The files under
 * `src/admin/actions/` (the one place meant to write) may call only the writing methods of `ACTION_WRITES`, which each action PR extends.
 * A violation is a call whose callee is a property or a string-literal element access named like a writing method of the store ports
 * and the services (`append`, `appendEntry`, `conditionalDebit`, `upsert`, `reverse`, `grant`, ...), or a raw Prisma write
 * (`$executeRaw`, `$executeRawUnsafe`, `$transaction`). Known limit: `const { append } = store; append(x)` and `store[name](x)` pass unseen.
 *
 * Usage: node scripts/check-admin-readonly.mjs [--root <dir>]
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import ts from 'typescript'

/** Limits on every child process; a hung one is killed outright. */
const CHILD_LIMITS = { timeout: 30_000, killSignal: 'SIGKILL' }

const SOURCE = /^src\/admin\/.*\.ts$/
const ACTIONS = /^src\/admin\/actions\//
const SPEC = /\.(?:spec|test)\.ts$/

/**
 * The writing methods the actions may call: the wallet service's `grant` and `adjust`, and the budget service's `upsertBudget`,
 * `removeBudget` and `rotateWindow`, and the pricing service's `upsertPrice`. A later action adds its own here, in its own PR.
 */
export const ACTION_WRITES = new Set([
  'grant',
  'adjust',
  'upsertBudget',
  'removeBudget',
  'rotateWindow',
  'upsertPrice'
])

/** The methods of the store ports and the services that write, plus the raw Prisma writers. */
export const WRITES = new Set([
  'append',
  'transition',
  'appendEntry',
  'conditionalDebit',
  'refundToSource',
  'reconcile',
  'upsert',
  'remove',
  'replace',
  'replaceManaged',
  'removeManaged',
  'rotate',
  'conditionalConsume',
  'adjustWindow',
  'consumeWindowOnce',
  'adjustWindowOnce',
  'commitReference',
  'dropReference',
  'setWindowStart',
  'upsertPriceVersion',
  'seedPrice',
  'clearEffectsOwed',
  'pruneApplication',
  'pruneGivenBack',
  'pruneGivenBackExcept',
  'put',
  'purge',
  'incrIfBelow',
  'decr',
  'reset',
  'deliver',
  'addEventSink',
  'useTracer',
  'grant',
  'debit',
  'refund',
  'adjust',
  'reverse',
  'hold',
  'capture',
  'release',
  'record',
  'upsertBudget',
  'removeBudget',
  'rotateWindow',
  'upsertPrice',
  'seedFromSnapshot',
  'onModuleInit',
  'consume',
  'commit',
  'reconcileWindow',
  'restoreReleasedHold',
  'settleOwedEffects',
  'settleAdjustment',
  'reportSettleFailure',
  'meter',
  '$executeRaw',
  '$executeRawUnsafe',
  '$transaction'
])

/** The member a property or element access names, when the source states it. */
function member(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text
  }
  return null
}

/**
 * The writing calls of one source text.
 *
 * @param {string} path The file's path.
 * @param {string} text The source.
 * @param {ReadonlySet<string>} [allowed] The writing methods this file may call; none when absent.
 * @returns {{line: number, method: string}[]}
 */
export function checkText(path, text, allowed = new Set()) {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const problems = []
  const visit = (node) => {
    const method = ts.isCallExpression(node) ? member(node.expression) : null
    if (method !== null && WRITES.has(method) && !allowed.has(method)) {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart(file))
      problems.push({ line: line + 1, method })
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return problems
}

/** Tracked source files of the admin layer that are still in the working tree. */
function trackedSources(root) {
  const listing = execFileSync('git', ['ls-files', '-z'], {
    ...CHILD_LIMITS,
    cwd: root,
    encoding: 'utf8'
  })
  return listing
    .split('\0')
    .filter((path) => SOURCE.test(path) && !SPEC.test(path) && existsSync(join(root, path)))
}

function main(argv) {
  if (argv.length > 0 && (argv.length !== 2 || argv[0] !== '--root')) {
    console.error('Usage: node scripts/check-admin-readonly.mjs [--root <dir>]')
    return 2
  }
  const root = resolve(argv[1] ?? process.cwd())
  const sources = trackedSources(root)
  // No file at all means the wrong directory or a layout this does not read, never a clean result.
  if (sources.length === 0) {
    console.error(`✖ No tracked source under src/admin/ in ${root}.`)
    return 1
  }
  let failed = 0
  for (const path of sources) {
    for (const { line, method } of checkText(
      path,
      readFileSync(join(root, path), 'utf8'),
      ACTIONS.test(path) ? ACTION_WRITES : undefined
    )) {
      failed += 1
      console.error(
        `✖ ${path}:${line} calls ${method}(), which writes; ${ACTIONS.test(path) ? 'an action may call only ' + [...ACTION_WRITES].join(', ') : 'the admin reads never write'}.`
      )
    }
  }
  if (failed > 0) return 1
  console.log(`✔ ${sources.length} admin source file(s) call no writing method.`)
  return 0
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  process.exitCode = main(process.argv.slice(2))
}
