import type { Config } from 'jest'

import manifest from './package.json' with { type: 'json' }

/**
 * Base Jest configuration. Specs are transformed by ts-jest against the
 * CommonJS-flavored `tsconfig.jest.json`. Worker count is capped at 50% to keep
 * memory bounded in CI and local runs. The global coverage threshold is 100% so
 * the per-PR `pnpm test:cov` gate enforces the same floor as the release gate,
 * with no drift. A run that matches no test fails, and `collectCoverageFrom` is
 * scoped to the shipped sources.
 */
const config: Config = {
  rootDir: '.',
  // What the build writes into the sources, as `tsup.config.ts` does.
  globals: { __PACKAGE_VERSION__: manifest.version },
  // `node`, plus a failure for a timer of `src` a spec file leaves pending. The path is relative: the Stryker runner
  // loads the environment itself and does not expand `<rootDir>`.
  testEnvironment: './test/environment/timer-guard.mjs',
  // `test/tooling` holds the specs that read the source text or run it in another process: they judge no mutant, so the
  // mutation run leaves that root out.
  roots: ['<rootDir>/src', '<rootDir>/test/tooling'],
  testMatch: ['<rootDir>/src/**/*.spec.ts', '<rootDir>/test/tooling/**/*.spec.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  transform: {
    '^.+\\.ts$': [
      'ts-jest',
      {
        tsconfig: 'tsconfig.jest.json',
      },
    ],
  },
  moduleNameMapper: {
    '^@bymax-one/nest-ai-tokens/shared$': '<rootDir>/src/shared/index.ts',
    '^@bymax-one/nest-ai-tokens/prices$': '<rootDir>/src/prices/index.ts',
    '^@bymax-one/nest-ai-tokens/prisma$': '<rootDir>/src/prisma/index.ts',
    '^@bymax-one/nest-ai-tokens/redis$': '<rootDir>/src/redis/index.ts',
    '^@bymax-one/nest-ai-tokens/observability$': '<rootDir>/src/observability/index.ts',
    '^@bymax-one/nest-ai-tokens/admin$': '<rootDir>/src/admin/index.ts',
    '^@bymax-one/nest-ai-tokens$': '<rootDir>/src/server/index.ts',
  },
  clearMocks: true,
  restoreMocks: true,
  passWithNoTests: false,
  maxWorkers: '50%',
  // `src/prisma/adapter-sql.ts` (row mappers, value and filter builders, SQL text) is pure and is covered here.
  // `src/prisma/index.ts`, the store that runs those statements
  // against PostgreSQL, and `src/prisma/wallet-writes.ts` and `src/prisma/wallet-transactions.ts`, the wallet-transaction statements and
  // bodies it calls, are owned by the Testcontainers e2e suite and are excluded from the unit gate by name.
  collectCoverageFrom: ['src/**/*.ts', '!src/prisma/index.ts', '!src/prisma/wallet-writes.ts', '!src/prisma/wallet-transactions.ts', '!**/*.spec.ts'],
  coverageThreshold: {
    global: {
      branches: 100,
      functions: 100,
      lines: 100,
      statements: 100,
    },
  },
}

export default config
