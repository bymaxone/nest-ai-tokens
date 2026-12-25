#!/usr/bin/env node
/**
 * @fileoverview Bundle class gate.
 * @layer scripts
 *
 * The entry points are separate, self-contained bundles. A module that one of them imports by a relative
 * path is copied into it, and so is every class that module reaches: a copy of a class the package root
 * exports is a different `instanceof` target, and the server's guards then stop recognising what the
 * entry point throws, without any error. Source-based gates cannot see it, because the unit suite maps
 * the specifiers to `src` and sees one copy.
 *
 * This gate lists the classes each bundle defines and compares the list with the classes that bundle is
 * meant to own. A class that is not on the list is a copy that arrived by an
 * import, so it fails here. A class that is added on purpose is added to the list in the same change.
 *
 * Usage: `node scripts/check-bundle-classes.mjs [distDir]` (run after `pnpm build`).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const tarball = process.env['PACKAGE_TARBALL']
// `PACKAGE_TARBALL` names the tarball a release gate has already packed: its bundles are read, not `dist/`.
const unpacked =
  process.argv[2] === undefined && tarball !== undefined && tarball !== ''
    ? mkdtempSync(join(tmpdir(), 'bundle-classes-'))
    : undefined
if (unpacked !== undefined)
  execFileSync('tar', ['-xzf', tarball, '-C', unpacked, '--strip-components=1', 'package/dist'])
const distDir =
  process.argv[2] ?? (unpacked === undefined ? join(rootDir, 'dist') : join(unpacked, 'dist'))

/**
 * The classes each secondary bundle owns. `LedgerIdempotencyConflict` and `WalletMissingError` are signals
 * the server recognises by a brand property, not by `instanceof`, so each bundle carries its own on purpose.
 * The root bundle is not listed: it defines the classes the others must not copy.
 */
const OWNED = {
  // The admin module and its read service: the root bundle does not export either, and a host injects them by class.
  admin: [
    'AiTokensAdminService',
    'AiTokensAdminActionsService',
    'BymaxAiTokensAdminModule',
    'ExportSlots'
  ],
  // `Sql`, `SqlClient` and `SqlExecutor` are the adapter's own statement type and executors: nothing outside
  // this bundle receives one, so nothing checks `instanceof` against it, and the bundle must carry them.
  // `BudgetApplications` and `RefusedByLimit` are the keyed budget movements and the signal that rolls a refused
  // consume back inside its transaction: both stay inside this bundle, so nothing checks `instanceof` against them.
  // `ProxyRefusedError` is what the argument copy raises for a Proxy: the store boundary turns it into a typed store
  // error before it leaves this bundle, so nothing checks `instanceof` against it.
  prisma: [
    'BudgetApplications',
    'LedgerIdempotencyConflict',
    'PrismaAiTokensStore',
    'ProxyRefusedError',
    'RefusedByLimit',
    'Sql',
    'SqlClient',
    'SqlExecutor',
    'WalletMissingError'
  ],
  // `CounterStoreError` is what the store rejects a failed command with: the root bundle does not export it, and a host
  // reads its `code`.
  redis: ['CounterStoreError', 'CounterValueOutOfRangeError', 'RedisBudgetCounterStore'],
  shared: [],
  prices: []
}

/** The names of the classes a bundle defines, from `class X`, `var X = class` and `X = class` forms. */
export function classesDefined(source) {
  const names = new Set()
  for (const match of source.matchAll(/(?:^|[\s;{}(,=])class\s+(?!extends\b)([A-Za-z_$][\w$]*)/gm))
    names.add(match[1])
  for (const match of source.matchAll(/([A-Za-z_$][\w$]*)\s*=\s*class\b/g)) names.add(match[1])
  return [...names].sort()
}

/**
 * What in the root bundle's code or declarations reaches the admin entry point: a name the admin bundle owns, or a module
 * specifier (static, dynamic or a declaration's `import('…')`) that names the admin folder or subpath. The root entry neither
 * exports the admin services nor loads them; a host that wants them imports `./admin`.
 *
 * @param {string} source The text of a root bundle file.
 * @returns {string[]} What was found, one entry per reference.
 */
export function adminReferences(source) {
  const names = OWNED.admin
    .filter((name) => new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(source))
    .map((name) => `the name ${name}`)
  const specifiers = [
    ...source.matchAll(/(?:\bfrom|\bimport\s*\(?|\brequire\s*\()\s*['"]([^'"]*)['"]/g)
  ]
    .map((match) => match[1])
    .filter((specifier) => /(?:^|[^a-z0-9])admin(?:[^a-z0-9]|$)/i.test(specifier))
    .map((specifier) => `an import of ${specifier}`)
  return [...names, ...specifiers]
}

let failed = false
console.log('Bundle class gate')
for (const file of ['index.mjs', 'index.d.ts']) {
  const path = join(distDir, 'server', file)
  if (!existsSync(path)) {
    console.error(`  ✗ server/${file} is missing — run \`pnpm build\` first`)
    failed = true
    continue
  }
  const found = adminReferences(readFileSync(path, 'utf8'))
  if (found.length > 0) {
    console.error(`  ✗ server/${file} reaches the admin entry point: ${found.join(', ')}`)
    failed = true
  } else console.log(`  ✓ server/${file}: neither exports nor imports the admin services`)
}
for (const [entry, owned] of Object.entries(OWNED)) {
  const file = join(distDir, entry, `index.mjs`)
  if (!existsSync(file)) {
    console.error(`  ✗ ${entry}/index.mjs is missing — run \`pnpm build\` first`)
    failed = true
    continue
  }
  const defined = classesDefined(readFileSync(file, 'utf8'))
  const copies = defined.filter((name) => !owned.includes(name))
  const missing = owned.filter((name) => !defined.includes(name))
  if (copies.length > 0) {
    console.error(
      `  ✗ ${entry}/index.mjs defines ${copies.join(', ')}, which it does not own: a relative import copied it into the bundle`
    )
    failed = true
  }
  if (missing.length > 0) {
    console.error(
      `  ✗ ${entry}/index.mjs no longer defines ${missing.join(', ')}: update the list in this script if that is intended`
    )
    failed = true
  }
  if (copies.length === 0 && missing.length === 0)
    console.log(
      `  ✓ ${entry}/index.mjs: ${defined.length === 0 ? 'no classes' : defined.join(', ')}`
    )
}
if (unpacked !== undefined) rmSync(unpacked, { recursive: true, force: true })
if (failed) process.exit(1)
console.log('✓ Every bundle defines only the classes it owns.')
