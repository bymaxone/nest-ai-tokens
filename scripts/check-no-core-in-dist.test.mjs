/**
 * @fileoverview Tests of the gate that keeps `@bymax-one/nest-core` out of the built package: it must pass a clean
 * build, fail on a planted reference in a bundle or a declaration, and leave the observability subpath alone.
 * @layer scripts
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { judge } from './check-no-core-in-dist.mjs'

const SCRIPT = fileURLToPath(new URL('./check-no-core-in-dist.mjs', import.meta.url))
const roots = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A throwaway package whose `dist` holds the given files (path to text). */
function pkg(files) {
  const root = mkdtempSync(join(tmpdir(), 'no-core-'))
  roots.push(root)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, 'dist', dirname(path)), { recursive: true })
    writeFileSync(join(root, 'dist', path), text)
  }
  return root
}

const cli = (root) =>
  spawnSync(process.execPath, [SCRIPT, '--root', root], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH }
  })

const CLEAN = {
  'server/index.mjs': 'export const a = 1\n',
  'server/index.d.ts': 'export declare const a: number\n',
  'shared/index.mjs': 'export const b = 2\n'
}
const PLANTED = "import { x } from '@bymax-one/nest-core/capabilities'\n"

describe('the no-core gate', () => {
  it('passes a build that never names the package', () => {
    const root = pkg(CLEAN)

    assert.deepEqual(judge(join(root, 'dist')), { files: 3, leaks: [] })
    assert.equal(cli(root).status, 0)
  })

  it('fails on a planted reference in a bundle', () => {
    const root = pkg({ ...CLEAN, 'server/index.mjs': PLANTED })
    const result = cli(root)

    assert.equal(result.status, 1)
    assert.match(result.stderr, /server\/index\.mjs/)
  })

  it('fails on a planted reference in a declaration only', () => {
    const root = pkg({ ...CLEAN, 'server/index.d.ts': `${PLANTED}export {}\n` })
    const result = cli(root)

    assert.equal(result.status, 1)
    assert.match(result.stderr, /server\/index\.d\.ts/)
  })

  it('fails on a reference in a nested folder or a shared chunk', () => {
    assert.deepEqual(judge(join(pkg({ ...CLEAN, 'server/chunks/a.mjs': PLANTED }), 'dist')).leaks, [
      join('server', 'chunks', 'a.mjs')
    ])
  })

  it('allows the observability subpath, which lists the package as a peer', () => {
    const root = pkg({
      ...CLEAN,
      'observability/index.mjs': PLANTED,
      'observability/index.d.ts': PLANTED
    })

    assert.deepEqual(judge(join(root, 'dist')).leaks, [])
    assert.equal(cli(root).status, 0)
  })

  it('does not take a folder that only starts with the allowed name for it', () => {
    const root = pkg({ ...CLEAN, 'observability-extra/index.mjs': PLANTED })

    assert.deepEqual(judge(join(root, 'dist')).leaks, [join('observability-extra', 'index.mjs')])
  })

  it('fails when there is no build to read, rather than passing on nothing', () => {
    const root = mkdtempSync(join(tmpdir(), 'no-core-'))
    roots.push(root)
    const result = cli(root)

    assert.equal(result.status, 1)
    assert.match(result.stderr, /pnpm build/)
  })
})
