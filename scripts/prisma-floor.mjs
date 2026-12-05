#!/usr/bin/env node
/**
 * @fileoverview Turns a throwaway checkout into one that holds `@prisma/client` at the lowest version its peer range
 * declares, so the typecheck and unit suite that follow prove the floor.
 * @layer scripts
 *
 * The shared `peer-floor` input moves only the packages it names, and the client's postinstall runs `prisma generate`
 * with the CLI the repository holds. A CLI of another major refuses that call, so the CLI moves with the client. The
 * older CLI also reads no `prisma.config.ts`, takes the datasource URL from the schema and generates nothing from a
 * schema without models, so the schema is rewritten from the shipped models.
 *
 * It rewrites tracked files, so it refuses to run unless `CI` is set.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  fail(
    'this rewrites package.json, the lockfile and the Prisma files: run it in a throwaway checkout with CI set'
  )

const manifest = JSON.parse(readFileSync(at('package.json'), 'utf8'))
const range = String(manifest.peerDependencies?.['@prisma/client'])
// The lowest of the caret alternatives; any other form is refused rather than guessed.
const floors = range.split('||').map((part) => /^\s*\^(\d+)\.(\d+)\.(\d+)\s*$/.exec(part))
if (floors.some((found) => found === null))
  fail(`no floor can be read from '@prisma/client': '${range}'`)
const [floor] = floors
  .map((found) => found.slice(1).map(Number))
  .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2])
  .map((numbers) => numbers.join('.'))

for (const name of ['@prisma/client', 'prisma']) manifest.devDependencies[name] = floor
writeFileSync(at('package.json'), `${JSON.stringify(manifest, null, 2)}\n`)

const head = `generator client {\n  provider = "prisma-client-js"\n}\n\ndatasource db {\n  provider = "postgresql"\n  url      = "postgresql://localhost:5432/ai_tokens_floor"\n}\n\n`
writeFileSync(
  at('prisma/schema.prisma'),
  `${head}${readFileSync(at('src/prisma/schema.prisma.fragment'), 'utf8')}`
)
rmSync(at('prisma.config.ts'))

execFileSync('pnpm', ['install', '--no-frozen-lockfile'], { cwd: ROOT, stdio: 'inherit' })

for (const name of ['@prisma/client', 'prisma']) {
  const { version } = JSON.parse(readFileSync(at(`node_modules/${name}/package.json`), 'utf8'))
  // A pnpm override of the name would leave another version installed and the run would prove nothing.
  if (version !== floor) fail(`'${name}' has floor ${floor} but ${version} is installed`)
  console.log(`${name}: testing ${version}`)
}
