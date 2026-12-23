import type { Config } from 'jest'
import base from './jest.config.ts'

/**
 * Jest configuration consumed by the Stryker mutation-testing runner. Coverage
 * collection is disabled because Stryker tracks mutant kills itself.
 */
const config: Config = {
  ...base,
  collectCoverage: false,
  coverageThreshold: undefined,
  // A watchman that stalls on its cookie file holds the run past the mutant timeout, and a mutant a test
  // fails on is then reported as a Timeout.
  watchman: false,
  // A mutant that keeps a timer running is for a test to kill: here the environment only clears it, so that the file's
  // context is freed between the runs one test runner makes.
  testEnvironmentOptions: { failOnSrcTimer: false },
  // The mutation run keeps to `src`: the specs of `test/tooling` read the source text or run it in another process.
  roots: ['<rootDir>/src'],
  testMatch: ['<rootDir>/src/**/*.spec.ts'],
  // The shared template specs stay under `src`. The scope spec reads the configs and the shipped source text from disk, which it
  // cannot do on instrumented files; the file-length and function-length specs run a repository script as a child process and
  // import nothing from `src`, so they judge no mutant.
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/src/stryker-scope.spec.ts', '<rootDir>/src/check-file-length.spec.ts', '<rootDir>/src/check-function-length.spec.ts', '<rootDir>/src/check-function-length.baseline.spec.ts', '<rootDir>/src/check-function-length.key.spec.ts'],
}

export default config
