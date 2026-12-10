#!/usr/bin/env node
/**
 * @fileoverview Turns a throwaway checkout into one that holds `@prisma/client` at the lowest version its peer range
 * declares, so the typecheck and unit suite that follow prove the floor.
 * @layer scripts
 *
 * The shared `peer-floor` input moves only the packages it names, and the client's postinstall runs `prisma generate`
 * with the CLI the repository holds. So the CLI and the driver adapter move with the client.
 *
 * It rewrites tracked files, so it refuses to run unless `CI` is set.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const at = (path) => join(ROOT, path)

/** Fails the process with a message. */
function fail(message) {
  console.error(`✗ ${message}`)
  process.exit(1)
}

if (!process.env.CI)
  fail('this rewrites package.json and the lockfile: run it in a throwaway checkout with CI set')

const manifest = JSON.parse(readFileSync(at('package.json'), 'utf8'))
const range = String(manifest.peerDependencies?.['@prisma/client'])
// One caret range; any other form is refused rather than guessed.
const found = /^\^(\d+\.\d+\.\d+)$/.exec(range)
if (found === null) fail(`no floor can be read from '@prisma/client': '${range}'`)
const floor = found[1]
const MOVED = ['@prisma/client', 'prisma', '@prisma/adapter-pg']

for (const name of MOVED) manifest.devDependencies[name] = floor
writeFileSync(at('package.json'), `${JSON.stringify(manifest, null, 2)}\n`)

execFileSync('pnpm', ['install', '--no-frozen-lockfile'], { cwd: ROOT, stdio: 'inherit' })

for (const name of MOVED) {
  const { version } = JSON.parse(readFileSync(at(`node_modules/${name}/package.json`), 'utf8'))
  // A pnpm override of the name would leave another version installed and the run would prove nothing.
  if (version !== floor) fail(`'${name}' has floor ${floor} but ${version} is installed`)
  console.log(`${name}: testing ${version}`)
}
