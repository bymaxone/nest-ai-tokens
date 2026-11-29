#!/usr/bin/env node
/**
 * @fileoverview Fails when a step that uses the TruffleHog action does not set `with.version` to the release its
 * pin names. The action runs the scanner image tagged by that input, which defaults to `latest`, so the commit pin
 * alone does not fix the binary. Plain Node, no dependencies.
 *
 *   node scripts/check-trufflehog-version.mjs [<repository root>]
 *
 * It reads the YAML files in `.github/workflows` and the action manifests under `.github/actions`. A step passes only
 * when its `uses:` line ends in `# vX.Y.Z` and its `with:` block holds `version: X.Y.Z`. The action named on a line it
 * cannot read as a step fails, and so does a tree with no such step. Exit status: 0 every step agrees, 1 otherwise.
 * @layer scripts
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const USES = /^ *(- +)?uses: *["']?trufflesecurity\/trufflehog@/i

/** The action named anywhere on a line, such as inside a flow mapping or on the line after `uses:`. */
const ACTION = /trufflesecurity\/trufflehog@/i

const indentOf = (line) => line.length - line.trimStart().length

const isContent = (line) => line.trim() !== '' && !line.trimStart().startsWith('#')

/**
 * The lines of the step that holds line `at`, with the dash of its first line blanked so every key lines up. The
 * first line above that is indented less than the keys must be that dash; otherwise the step is returned empty.
 */
export function stepLines(lines, at) {
  const column = lines.at(at).search(/uses:/i)
  const outside = (line) => isContent(line) && indentOf(line) < column
  let start = at
  while (start > 0 && !outside(lines.at(start))) start -= 1
  if (!/^ *-(\s|$)/.test(lines.at(start))) return { column, step: [] }
  let end = at + 1
  while (end < lines.length && !outside(lines.at(end))) end += 1
  const step = lines.slice(start, end)
  step[0] = step[0].replace('-', ' ')
  return { column, step: step.filter(isContent) }
}

/** The `with.version` of a step as written, without quotes or comment; `undefined` when there is none to read. */
export function versionInput(step, column) {
  const withAt = step.findIndex(
    (line) => indentOf(line) === column && /^ *with:(\s+#.*)?\s*$/.test(line)
  )
  if (withAt === -1) return undefined
  let childIndent
  for (let at = withAt + 1; at < step.length; at += 1) {
    const line = step.at(at)
    if (indentOf(line) <= column) break
    childIndent ??= indentOf(line)
    const match =
      indentOf(line) === childIndent && /^ *version: +(["']?)([^"'#\s]+)\1(\s+#.*)?\s*$/.exec(line)
    if (!match) continue
    const continued = at + 1 < step.length && indentOf(step[at + 1]) > childIndent
    return continued ? undefined : match[2]
  }
  return undefined
}

/** `{ line, message }` for each TruffleHog step of one file that does not agree, and the number of steps seen. */
export function checkText(text) {
  const lines = text.split(/\r?\n/)
  const problems = []
  let steps = 0
  lines.forEach((line, at) => {
    if (!isContent(line) || !ACTION.test(line)) return
    steps += 1
    const report = (message) => problems.push({ line: at + 1, message })
    if (!USES.test(line)) {
      report(
        'the action is named in a form this check cannot read: write the step with `uses:` on its own line.'
      )
      return
    }
    const pinned = /\s# *v(\d+\.\d+\.\d+)\s*$/.exec(line)?.[1]
    if (!pinned) {
      report('the `uses:` line does not end in `# vX.Y.Z`, so the pinned release cannot be read.')
      return
    }
    const { column, step } = stepLines(lines, at)
    const version = versionInput(step, column)
    if (version === pinned) return
    const found =
      version === undefined ? 'has no readable `with.version`' : `has \`with.version: ${version}\``
    report(
      `the pin says v${pinned} but the step ${found}. A Dependabot SHA bump moves the pin comment and leaves ` +
        `\`with.version\` as it was, so the scanner that runs is not the pinned release. Set \`version: ${pinned}\`.`
    )
  })
  return { steps, problems }
}

/** The workflow files and composite action manifests of a repository. */
export function filesToCheck(root) {
  const list = (dir, recursive) => {
    try {
      return readdirSync(join(root, dir), { recursive, encoding: 'utf8' }).map((name) =>
        join(root, dir, name)
      )
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
  }
  return [
    ...list('.github/workflows', false).filter((path) => /\.ya?ml$/.test(path)),
    ...list('.github/actions', true).filter((path) => /(^|[\\/])action\.ya?ml$/.test(path))
  ].sort()
}

/** The verdict for one repository: `{ ok, messages }`. */
export function checkRepository(root) {
  let steps = 0
  const messages = []
  for (const path of filesToCheck(root)) {
    const result = checkText(readFileSync(path, 'utf8'))
    steps += result.steps
    for (const { line, message } of result.problems)
      messages.push(`${relative(root, path)}:${line}: ${message}`)
  }
  if (steps === 0)
    return {
      ok: false,
      messages: ['No step uses trufflesecurity/trufflehog: remove this check or fix the root.']
    }
  if (messages.length > 0) return { ok: false, messages }
  return { ok: true, messages: [`${steps} TruffleHog step(s) run the release their pin names.`] }
}

/**
 * Whether Node was started on this file. Both sides are resolved to real paths: a symlinked
 * spelling that compared unequal would skip the run and still exit 0.
 */
function isEntryPoint() {
  const entry = process.argv[1]
  return (
    entry !== undefined &&
    existsSync(entry) &&
    realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  )
}

if (isEntryPoint()) {
  const { ok, messages } = checkRepository(resolve(process.argv[2] ?? '.'))
  for (const message of messages) (ok ? console.log : console.error)(message)
  process.exitCode = ok ? 0 : 1
}
