#!/usr/bin/env node
/**
 * Consumer runtime gate.
 *
 * Every other gate reads the source or the type declarations. This one packs the
 * tarball, lays it out the way npm would, and boots NestJS against it — in ESM
 * and in CommonJS — because a defect in how the entry points are *bundled* is
 * invisible to all of them.
 *
 * What it proves: an error thrown by `PrismaAiTokensStore`, from the `./prisma`
 * subpath, satisfies `instanceof AiTokensException` against the class the package
 * root exports. Entry points are separate bundles, so a class reached from two of
 * them by a relative path is copied into each, and a copied class is a different
 * `instanceof` target. The server guards on `instanceof AiTokensException` in four
 * places, so a second copy does not crash — it silently reclassifies store errors
 * as unexpected ones, which no source-based gate can observe: the unit suite maps
 * the specifiers to `src` and sees a single copy.
 *
 * It shells out to `npm pack` and `tar`, both of which have to be on PATH. That
 * is deliberate: packing through npm itself is what makes the gate inspect the
 * same tarball a publish would produce, rather than a directory that resembles
 * it. On Windows, run it from a shell that provides `tar` (Git Bash, WSL, or
 * Windows 10 1803+, which ships bsdtar).
 *
 * Usage: `node scripts/check-consumer-runtime.mjs` (run after `pnpm build`).
 */
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareHostProbe } from './consumer-host-probe.mjs'

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..')
// Read from the manifest rather than hard-coded: this gate exists to inspect
// the packed artifact, so a rename must not leave it silently checking a
// package that no longer exists.
const packageName = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')).name

// The consumer lives inside the repository so Node walks up to the repo's own
// `node_modules` for the peer dependencies. Nothing is installed and nothing is
// fetched; only the package under test comes from the tarball.
const consumerDir = join(rootDir, '.consumer-runtime-check')

/** Values the package root must expose, whatever the resolution mode. */
const ROOT_EXPORTS = ['AiTokensException', 'BymaxAiTokensModule']

/** Values each secondary subpath must expose. */
const SUBPATH_EXPORTS = {
  './prisma': ['PrismaAiTokensStore'],
  './redis': ['RedisBudgetCounterStore'],
  './shared': [],
  './prices': []
}

/**
 * The probe, identical in both formats. Only the bindings it opens with differ,
 * which is the point: the same assertions have to hold under `import` and under
 * `require`, and only running both can show that they do.
 */
const probeBody = `
const failures = []

const absent = ${JSON.stringify(ROOT_EXPORTS)}.filter((n) => root[n] === undefined)
if (absent.length) failures.push('root does not export: ' + absent.join(', '))
for (const [subpath, names] of Object.entries(${JSON.stringify(SUBPATH_EXPORTS)})) {
  const missing = names.filter((n) => loaded[subpath][n] === undefined)
  if (missing.length) failures.push(subpath + ' does not export: ' + missing.join(', '))
}

const main = async () => {
  // A Prisma client that always reports "no such wallet", which is the documented
  // path to AI_TOKENS_INSUFFICIENT_CREDITS and the cheapest reachable throw site. It has only
  // the three members the store is typed to need.
  const fakePrisma = { $queryRawUnsafe: async () => [], $executeRawUnsafe: async () => 0, $transaction: async (fn) => fn(fakePrisma) }
  const store = new prisma.PrismaAiTokensStore(fakePrisma)

  let thrown
  try {
    await store.reconcile({ tenantId: 't', userId: 'u' })
  } catch (error) {
    thrown = error
  }

  if (thrown === undefined) {
    failures.push('reconcile did not throw on a missing wallet — the probe is no longer reaching the throw site')
  } else if (!(thrown instanceof root.AiTokensException)) {
    const name = thrown && thrown.constructor ? thrown.constructor.name : String(thrown)
    failures.push(
      './prisma threw ' + name + ' which is not an instanceof the root AiTokensException — ' +
        'the four server guards would silently misclassify it',
    )
  }

  // A key in the namespace the store keeps for itself is refused before any query, so the refusal is
  // reachable without a database. The store builds the error from the class it imports from the package
  // root; a second copy of that class, bundled in through a relative import, would fail the check below.
  let refused
  try {
    await store.appendEntry(
      { tenantId: 't', ownerType: 'user', ownerId: 'u' },
      { walletId: '', type: 'refund', amountNanoUsd: 1n, priority: 0, effectiveAt: new Date(), idempotencyKey: 'activate:probe' },
    )
  } catch (error) {
    refused = error
  }

  if (refused === undefined) {
    failures.push('appendEntry accepted a key in the reserved activation namespace')
  } else if (!(refused instanceof root.AiTokensException)) {
    const name = refused && refused.constructor ? refused.constructor.name : String(refused)
    failures.push('./prisma refused a reserved key with ' + name + ' which is not an instanceof the root AiTokensException')
  }

  if (failures.length) {
    for (const failure of failures) console.error('  ✗ ' + failure)
    process.exit(1)
  }
  console.log('  ✓ ' + FORMAT + ': ./prisma errors satisfy instanceof against the root AiTokensException')
}

main().catch((error) => {
  console.error('  ✗ ' + FORMAT + ' probe crashed: ' + (error && error.stack ? error.stack : error))
  process.exit(1)
})
`

const esmProbe = `import * as root from '${packageName}'
import * as prisma from '${packageName}/prisma'
import * as redis from '${packageName}/redis'
import * as shared from '${packageName}/shared'
import * as prices from '${packageName}/prices'
const loaded = { './prisma': prisma, './redis': redis, './shared': shared, './prices': prices }
const FORMAT = 'ESM'
${probeBody}`

const cjsProbe = `const root = require('${packageName}')
const prisma = require('${packageName}/prisma')
const loaded = {
  './prisma': prisma,
  './redis': require('${packageName}/redis'),
  './shared': require('${packageName}/shared'),
  './prices': require('${packageName}/prices'),
}
const FORMAT = 'CJS'
${probeBody}`

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 300_000,
    ...options
  })
}

function cleanup() {
  rmSync(consumerDir, { recursive: true, force: true })
}

console.log('Consumer runtime gate')

// With `PACKAGE_TARBALL` the gate inspects that file, so a working tree without `dist/` is fine.
if (!process.env['PACKAGE_TARBALL'] && !existsSync(join(rootDir, 'dist'))) {
  console.error('✗ dist/ is missing — run `pnpm build` first')
  process.exit(1)
}

cleanup()
const packDir = mkdtempSync(join(tmpdir(), 'nest-ai-tokens-pack-'))
let failed = false

try {
  // `PACKAGE_TARBALL` names the tarball a release gate has already packed, so the file inspected here is the
  // file that is published. Without it the gate packs one itself.
  let tarball = process.env['PACKAGE_TARBALL']
  if (tarball === undefined || tarball === '') {
    // `--ignore-scripts` keeps `prepublishOnly` from rebuilding underneath the
    // artifact this gate is meant to inspect.
    // The tarball is located by reading the directory it was packed into, not by
    // parsing `npm pack`'s stdout. Inside a publish, npm writes notices around the
    // filename, so taking the last line yields a path with trailing text and `tar`
    // fails on a name that does not exist. The directory is freshly created and
    // holds exactly one archive.
    // `npm_config_dry_run` is cleared for the child: a `npm publish --dry-run`
    // pre-flight exports it, the nested pack inherits it, and a dry pack writes no
    // file — so the gate would report a missing tarball for a reason that has
    // nothing to do with the package. Cleared, the gate means the same thing in
    // every context it can be invoked from.
    const packEnv = { ...process.env }
    delete packEnv['npm_config_dry_run']
    // `cwd: rootDir`: the package to pack is this repository's, whatever directory
    // the script was invoked from. Without it the gate would inspect whichever
    // package npm resolved from the caller's cwd.
    run('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', packDir], {
      cwd: rootDir,
      env: packEnv
    })
    const packed = readdirSync(packDir).filter((name) => name.endsWith('.tgz'))
    if (packed.length !== 1) {
      throw new Error(`expected one tarball in ${packDir}, found ${packed.length}`)
    }
    tarball = join(packDir, packed[0])
  }

  const packageDir = join(consumerDir, 'node_modules', packageName)
  mkdirSync(packageDir, { recursive: true })
  run('tar', ['-xzf', tarball, '-C', packageDir, '--strip-components=1'])

  writeFileSync(
    join(consumerDir, 'package.json'),
    `${JSON.stringify({ name: 'consumer-runtime-check', private: true, version: '0.0.0', type: 'module' }, null, 2)}\n`
  )
  // A host on Prisma 7's `prisma-client` generator has no `.prisma/client`, so loading `@prisma/client`
  // fails. The stub below fails the same way, and shadows the repository's own copy for the consumer:
  // the entry points have to work without ever loading it.
  const stubDir = join(consumerDir, 'node_modules', '@prisma', 'client')
  mkdirSync(stubDir, { recursive: true })
  writeFileSync(
    join(stubDir, 'package.json'),
    `${JSON.stringify({ name: '@prisma/client', version: '7.0.0', main: 'index.js' })}\n`
  )
  writeFileSync(
    join(stubDir, 'index.js'),
    'throw new Error("Cannot find module \'.prisma/client/default\'")\n'
  )
  writeFileSync(join(consumerDir, 'probe.mjs'), esmProbe)
  writeFileSync(join(consumerDir, 'probe.cjs'), cjsProbe)

  for (const probe of ['probe.mjs', 'probe.cjs']) {
    try {
      process.stdout.write(run('node', [probe], { cwd: consumerDir, stdio: 'pipe' }))
    } catch (error) {
      process.stdout.write(error.stdout ?? '')
      process.stderr.write(error.stderr ?? '')
      failed = true
    }
  }

  // The host a consumer writes: a Nest application over HTTP with the README's controller, resolving the guard
  // and the interceptor from the tarball, and the guard acting on what it is asked.
  const host = prepareHostProbe(rootDir, consumerDir)
  try {
    process.stdout.write(run(host.command, host.args, { cwd: host.cwd, stdio: 'pipe' }))
  } catch (error) {
    process.stdout.write(error.stdout ?? '')
    process.stderr.write(error.stderr ?? '')
    failed = true
  }
} catch (error) {
  console.error(`✗ gate setup failed: ${error.message}`)
  if (error.stderr) process.stderr.write(error.stderr)
  failed = true
} finally {
  cleanup()
  rmSync(packDir, { recursive: true, force: true })
}

if (failed) {
  console.error('\n✗ The published artifact does not work for a consumer.')
  process.exit(1)
}

console.log(
  '✓ Entry points share one runtime in ESM and CommonJS, and a host boots and is guarded by the tarball.'
)
