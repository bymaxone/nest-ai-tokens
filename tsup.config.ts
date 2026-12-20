import { cpSync } from 'node:fs'
import { defineConfig, type Options } from 'tsup'

import manifest from './package.json' with { type: 'json' }

/**
 * Bundling configuration for the six published subpaths. Every `@nestjs/*`
 * package, `reflect-metadata`, and the optional peers (`@prisma/client`,
 * `ioredis`, `@nestjs/event-emitter`, `@opentelemetry/api`) stay external so
 * they are never bundled — the library declares them as peer dependencies and
 * resolves them from the host application at runtime. The `shared` and `prices`
 * entries carry zero dependencies (pure types, constants, and data). Chunk
 * splitting is disabled so each subpath is a self-contained bundle with no
 * shared cross-entry chunks.
 */
const external = [
  /^@nestjs\//,
  'reflect-metadata',
  /^rxjs/,
  '@prisma/client',
  'ioredis',
  '@nestjs/event-emitter',
  '@opentelemetry/api',
  '@prometheus-io/client',
  /^@bymax-one\/nest-core/,
  // The server lazily imports the ./prices subpath by its published name; keep it
  // external so it resolves from the consumer's install rather than being bundled.
  /^@bymax-one\/nest-ai-tokens/
]

const base: Omit<Options, 'entry'> = {
  format: ['esm'],
  dts: true,
  tsconfig: 'tsconfig.build.json',
  outDir: 'dist',
  outExtension: () => ({ js: '.mjs' }),
  external,
  target: 'node26',
  clean: false,
  splitting: false,
  treeshake: true,
  sourcemap: false
}

export default defineConfig([
  {
    ...base,
    entry: { 'server/index': 'src/server/index.ts' },
    // The capability contribution reports the package version; the build writes it in, so nothing reads a file at run time.
    define: { __PACKAGE_VERSION__: JSON.stringify(manifest.version) }
  },
  { ...base, entry: { 'shared/index': 'src/shared/index.ts' } },
  { ...base, entry: { 'prices/index': 'src/prices/index.ts' } },
  {
    ...base,
    entry: { 'prisma/index': 'src/prisma/index.ts' },
    // Ship the schema fragment + SQL migrations alongside the adapter so hosts can
    // merge/apply them from `dist/prisma/` (they are data, not bundled code). A
    // Node-based copy keeps the build cross-platform (no POSIX `cp` dependency).
    onSuccess: (): Promise<void> => {
      cpSync('src/prisma/schema.prisma.fragment', 'dist/prisma/schema.prisma.fragment')
      cpSync('src/prisma/migrations', 'dist/prisma/migrations', { recursive: true })
      return Promise.resolve()
    }
  },
  { ...base, entry: { 'redis/index': 'src/redis/index.ts' } },
  { ...base, entry: { 'observability/index': 'src/observability/index.ts' } },
  { ...base, entry: { 'admin/index': 'src/admin/index.ts' } }
])
