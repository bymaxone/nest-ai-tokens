/**
 * @fileoverview What differs in this library from the shared mutation-scope spec: the shipped source that `mutate` leaves out and why,
 * the expected shape of the package entries, the end-to-end suites that own the PostgreSQL store, and the data files the build ships.
 * The spec that reads it is a template of the shared CI repository and is not compared with this file.
 * @layer tests
 */
import type { Exclusion } from './stryker-scope.types'

/** Every shipped source file that `mutate` leaves out. */
export const EXCLUSIONS: readonly Exclusion[] = [
  {
    kind: 'e2e-owned',
    reason:
      'The store runs its statements against PostgreSQL, so a mutant needs a database to be judged: it has no unit spec, ' +
      'and the Testcontainers suite on the four Prisma cells pins its behaviour. Mutating it would start one database ' +
      'per mutant, hours per cell.',
    files: [
      'src/prisma/index.ts',
      'src/prisma/wallet-writes.ts',
      'src/prisma/wallet-transactions.ts'
    ]
  }
]

/** What the package entries of `tsup.config.ts` must yield. */
export const EXPECTED = {
  entries: 7,
  includes: [
    'src/server/index.ts',
    'src/shared/index.ts',
    'src/prices/index.ts',
    'src/redis/index.ts',
    'src/prisma/index.ts',
    'src/observability/index.ts',
    'src/admin/index.ts'
  ],
  shipped: 230
} as const

/** The end-to-end suites that exercise the subpath of the end-to-end-owned files. */
export const E2E_OWNED: { readonly suites: readonly string[]; readonly subpath: string } | null = {
  suites: ['wallet-plan-stability', 'prisma-wallet-budget', 'prisma-migrations'].map(
    (name) => `test/e2e/${name}.e2e-spec.ts`
  ),
  subpath: '@bymax-one/nest-ai-tokens/prisma'
}

/** Shipped files that are data, not TypeScript, copied next to the Prisma bundle by `tsup.config.ts`. */
export const SHIPPED_DATA = [
  { path: 'src/prisma/schema.prisma.fragment', tsupNeedle: 'src/prisma/schema.prisma.fragment' },
  { path: 'src/prisma/migrations', tsupNeedle: 'src/prisma/migrations' }
] as const
