/**
 * @fileoverview Proves that the published package depends on `@bymax-one/nest-core` only where it says so. The
 * capability contract is declared locally in the server bundle so that a host without that package still loads it;
 * a stray import of the package would break that host at run time. Every built code or declaration file (`.mjs`,
 * `.cjs`, `.js`, `.d.ts`, `.d.mts`, `.d.cts`) outside `dist/observability/`, the one subpath that lists the package
 * as a peer, must be free of the name. Run after `pnpm build`, as part of `check:published`.
 * @layer scripts
 *
 * Usage: node scripts/check-no-core-in-dist.mjs [--root <dir>]
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const NAME = '@bymax-one/nest-core'
/** The one built folder that may name the package. */
const ALLOWED = 'observability'
const SUFFIXES = ['.mjs', '.cjs', '.js', '.d.ts', '.d.mts', '.d.cts']

/** Every built file under `dir` that is code or a declaration. */
function builtFiles(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return builtFiles(path)
    return SUFFIXES.some((suffix) => entry.name.endsWith(suffix)) ? [path] : []
  })
}

/**
 * Judge a build folder.
 *
 * @param {string} dist The folder the build wrote.
 * @returns {{ files: number, leaks: string[] }} How many files were read and which of them name the package.
 */
export function judge(dist) {
  const files = builtFiles(dist).filter((file) => relative(dist, file).split(sep)[0] !== ALLOWED)
  const leaks = files
    .filter((file) => readFileSync(file, 'utf8').includes(NAME))
    .map((file) => relative(dist, file))
  return { files: files.length, leaks }
}

/** Run the check on a package root; returns the process exit status. */
export function run(root) {
  const { files, leaks } = judge(join(root, 'dist'))
  if (files === 0) {
    console.error('✖ No built file to check: run `pnpm build` first.')
    return 1
  }
  if (leaks.length > 0) {
    console.error(
      `✖ ${NAME} is named outside dist/${ALLOWED}/:\n${leaks.map((leak) => `  - ${leak}`).join('\n')}`
    )
    return 1
  }
  console.log(`✔ ${NAME} is named in none of the ${files} built files outside dist/${ALLOWED}/.`)
  return 0
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  const at = process.argv.indexOf('--root')
  const root = at === -1 ? join(import.meta.dirname, '..') : (process.argv[at + 1] ?? '')
  process.exit(run(root))
}
