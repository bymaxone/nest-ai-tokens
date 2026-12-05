/**
 * @fileoverview Holds the lists of the mutation-scope data to what the build publishes. The shared scope spec checks that
 * everything listed is there, so a list that lost an item would still pass it.
 * @layer tests
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { EXPECTED, SHIPPED_DATA } from './stryker-scope.data'
import { defined } from '../test/fakes/defined'

const ROOT = resolve(__dirname, '..')
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')

/** The source file behind each subpath of `exports`: the root is the server layer, `./x` is `src/x`. */
function publishedEntries(): string[] {
  const manifest = JSON.parse(read('package.json')) as { exports: Record<string, unknown> }
  return Object.keys(manifest.exports)
    .filter((subpath) => subpath !== './package.json')
    .map((subpath) => `src/${subpath === '.' ? 'server' : subpath.slice(2)}/index.ts`)
}

/** Every path `tsup.config.ts` copies into the build output. */
function copiedByTheBuild(): string[] {
  return [...read('tsup.config.ts').matchAll(/cpSync\(\s*'([^']+)'/g)].map((match) =>
    defined(match[1])
  )
}

describe('mutation scope data', () => {
  /** An entry missing from the list is an entry whose absence from the shipped source nothing would notice. */
  it('expects the source of every published subpath', () => {
    expect([...EXPECTED.includes].sort()).toEqual(publishedEntries().sort())
  })

  /** A copied file missing from the list is shipped data nothing checks for. */
  it('lists every file the build copies, looked for by its own path', () => {
    const copied = copiedByTheBuild().sort()
    expect(SHIPPED_DATA.map(({ path }) => path).sort()).toEqual(copied)
    expect(SHIPPED_DATA.map(({ tsupNeedle }) => tsupNeedle).sort()).toEqual(copied)
  })
})
