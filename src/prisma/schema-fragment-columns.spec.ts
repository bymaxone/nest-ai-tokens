/**
 * @fileoverview The Prisma schema fragment declares the same columns as the shipped SQL migrations, table by table: a host that
 * builds its schema from the fragment gets every column the library writes, and one that applied the migrations by hand finds no
 * column its schema does not declare.
 * @layer prisma
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const DIR = join(__dirname)
const MIGRATIONS = join(DIR, 'migrations')

/** A table name and the set of its column names. */
type Tables = Map<string, Set<string>>

/** The SQL of a migration without its comment lines, so a rollback note in a header is never read as a statement. */
function statements(sql: string): string {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
}

/** The columns every migration creates, adds or drops, applied in file order. */
function migratedColumns(): Tables {
  const tables: Tables = new Map()
  const files = readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith('.sql'))
    .sort()
  for (const file of files) {
    const sql = statements(readFileSync(join(MIGRATIONS, file), 'utf8'))
    for (const created of sql.matchAll(/CREATE TABLE "(\w+)" \(([\s\S]*?)\n\);/g)) {
      const columns = new Set<string>()
      for (const line of (created[2] ?? '').split('\n')) {
        const name = /^\s*"(\w+)"\s+[A-Z]/.exec(line)?.[1]
        if (name !== undefined) columns.add(name)
      }
      tables.set(created[1] ?? '', columns)
    }
    for (const added of sql.matchAll(/ALTER TABLE "(\w+)" ADD COLUMN(?: IF NOT EXISTS)? "(\w+)"/g))
      tables.get(added[1] ?? '')?.add(added[2] ?? '')
    for (const dropped of sql.matchAll(/ALTER TABLE "(\w+)" DROP COLUMN(?: IF EXISTS)? "(\w+)"/g))
      tables.get(dropped[1] ?? '')?.delete(dropped[2] ?? '')
  }
  return tables
}

/** The scalar fields of every model of the fragment, keyed by the table the model maps to. */
function declaredColumns(): Tables {
  const text = readFileSync(join(DIR, 'schema.prisma.fragment'), 'utf8')
  const blocks = [...text.matchAll(/^model (\w+) \{\n([\s\S]*?)\n\}/gm)]
  const models = new Set(blocks.map((block) => block[1] ?? ''))
  const tables: Tables = new Map()
  for (const block of blocks) {
    const body = block[2] ?? ''
    const table = /@@map\("(\w+)"\)/.exec(body)?.[1]
    if (table === undefined) continue
    const columns = new Set<string>()
    for (const line of body.split('\n')) {
      const field = /^\s{2}(\w+)\s+(\w+)(\[\])?\??/.exec(line)
      if (field === null || models.has(field[2] ?? '')) continue
      columns.add(field[1] ?? '')
    }
    tables.set(table, columns)
  }
  return tables
}

describe('the schema fragment and the SQL migrations', () => {
  const migrated = migratedColumns()
  const declared = declaredColumns()

  /** The two sides name the same tables, so a table one of them lacks is a failure of its own. */
  it('name the same tables', () => {
    expect([...declared.keys()].sort()).toEqual([...migrated.keys()].sort())
  })

  /** Every table carries the same column set on both sides; the listing names the side that lacks a column. */
  it.each([...migrated.keys()].sort())('agree on the columns of %s', (table) => {
    const sql = [...(migrated.get(table) ?? [])].sort()
    const fragment = [...(declared.get(table) ?? [])].sort()
    expect({
      onlyInMigrations: sql.filter((name) => !fragment.includes(name)),
      onlyInFragment: fragment.filter((name) => !sql.includes(name))
    }).toEqual({ onlyInMigrations: [], onlyInFragment: [] })
  })
})
