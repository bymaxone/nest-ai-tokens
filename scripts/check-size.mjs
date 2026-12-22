#!/usr/bin/env node
// @ts-check
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib'

/**
 * Brotli-compressed bundle budgets in bytes (never gzip). Every peer dependency
 * (NestJS, Prisma, ioredis, the event emitter, OpenTelemetry) stays external, so
 * each shipped bundle is library code only. The `shared` entry is pure types,
 * constants, normalizers, and cost math; the `prices` entry is a data-only price
 * snapshot.
 * Measured at maximum brotli quality.
 */
const BUDGETS = [
  // 43_740: the services, the idempotent replay path in `record()` (per-key serialization,
  // request-field matching, the shared field-role table), the instant that locates a budget window
  // on every charge, rollback and reversal, and the enforcement that runs before the record is written
  // (its charge, its rollback, the replay of its wallet debit and the test of whether a losing attempt shares it), and
  // the same settlement of a failed append for a hold, the tenant check of the budget admin paths, and the caller check of capture and
  // release. The budget keeps headroom so a correct fix is not squeezed to fit. A change that grows this bundle past the budget states why in its
  // commit and its CHANGELOG entry.
  // 49_790: the budget-reference sweeper, the verdict and lookup module that decides each reference, the settlement
  // retention option and its boot validation, the key helpers they share, and the read of the compensating row's marker
  // before a reversal's application is pruned, and the pause of the given-back pruning while an owed marker is older than the
  // retention.
  // 51_190 adds the give-back of orphan wallet debits: the sweeper that walks the debit listing and appends the claim row
  // (about 1.3 KB), the claim and rollback-key helpers (about 0.4 KB), and the refund branch, the refusal of a late append
  // and the reaper step that call them.
  // 51_582 adds the per-tenant guard of the given-back pruning: the read of the tenants that owe effects, the fallbacks to the
  // pause for every tenant, and the call of the store's pruning that spares them.
  // 51_653 holds the row's instant that the hold's reservation and its two rollbacks take, to locate the windows they charge
  // and give back.
  // 51_838 holds the guard that keeps the reaper's timer from starting a sweep while the previous one runs, and its skipped-tick line.
  // 52_383 holds the guards of the numbers the library takes at its boundaries: the options of the wallets, the budget limits and
  // thresholds, the wallet amounts and grant fields, the hold estimates and the token counts of a usage.
  // 52_442 holds the shared summary of a caught error that the reaper and the two sweepers log.
  // 53_046 holds the tests of the documented budget policies and rating modes, the policy a stored budget is evaluated with, the
  // lists of option keys that a group of options set to null is read through, and the refusal of a null integrity-chain flag.
  // 53_286 holds the tests of the dates a caller supplies: a budget's anchor and expiry, a rotation's and a reconciliation's window
  // start, a record's instant, an estimate's and a rate lookup's instant, a budget movement's instant, a price version's start and the
  // bounds of a ledger, report or wallet-entry filter.
  // 53_610 holds the watchdog that abandons a hold-reaper sweep that never settles, and its stalled-tick line.
  // 53_604 holds the bound on an identifier that an error's details carry.
  // 61_963 holds the argument guards of every public method (typed refusal of an argument of the wrong kind), the supported range and the cross-realm test of a date,
  // the shape checks of every option group and switch, the wallet reconcile mapping, the cap of two running reaper sweeps, the single read of every date a caller supplies, the NUL and range checks of text and amounts, the field reads that refuse a getter that throws, the copy of the lists and objects nested in an input with the plain-key label of a refusal, and the absorption of a failing sink or callback with the total description of an error.
  // It also holds the typed field list of every input of the metering calls, the wallet reference, the scopes and the rate lookup, read by name, the per-variant read of a hold estimate, the ancestor path and the depth of the usage read of a record and a capture, the budget of containers and values one read may visit, and the view that hands a raw provider response to its normalizer.
  // The prisma bundle's 16_042 holds the boundary that types every failure of the store, and the stale-reference, prune and given-back statements, the budget-row statement
  // builders, the cross-wallet debit listing, the given-back pruning that spares tenants and the shape test of the driver code
  // that a store error repeats. 16_786 adds the adapter kinds that mean the connection, not the call, failed, and the brand test that reads a date of another realm as a date.
  // 63_247 (server) and 17_710 (prisma) hold the check of every store, host and driver promise before and after its native await, the realm and
  // intrinsic checks, and the array helpers that read no live Array.prototype member; each budget is the measured size plus 30. The server's
  // 63_247 also holds the wait that marks the rejection of a host promise as handled when the realm check refuses it, a native await in a
  // try/catch that reads no `Promise[Symbol.species]`. 63_319 (server) also holds the thenable test of the guarded store (a plain object with a `then` of its own), the
  // choice of the Proxy test by the caller of `settled`, and the engine-prototype capture of the promise module; the server bundle measures 63_289.
  // 63_367 (server) also holds the handled rejection of a promise refused on a polluted realm and the Proxy-on-chain check kept when thenables are
  // allowed; the server bundle measures 63_337.
  // 64_218 (server) and 19_498 (prisma) also hold the refund to its source (the debit lookup, the cap, the split by largest remainder, the expiry of a part that lands
  // on an expired grant), the balance at an instant and its breakdown, the per-wallet entry sequence and the order and balance columns of every entry insert, and the
  // typed refusals and field lists of those inputs, the order check of the entry list and the millisecond clock of a grant's balance; they measure 64_218 and 19_483.
  // 64_628 (server) also holds the `@Inject` of the three services the guard names beside its options token, which a host's `@UseGuards(BudgetGuard)` is built from, the
  // refusal, before the handler, of a model-less hold estimate that strict pricing could only fail to settle, and the record of the thirteen functions the language defines on
  // `Reflect` in place of every function of it; the server bundle measures 64_598.
  // 65_861 (server) also holds the settle failure that leaves the interceptor's hold pending, the `ai_tokens.settle.failed` event of the interceptor and of
  // `meter()`, with or without a hold, the interceptor's single catch that keeps the handler's error apart from the settle's, the announcement that survives a host
  // logger or substitute service that throws, the bound on its correlation id, the append watch that is the only second argument `record()` honours and the
  // reaper's further batches; the server bundle measures 65_831.
  // 65_905 (server) and 19_572 (prisma) also hold the fourth argument of a wallet append that says a grant's `effectiveAt` was defaulted, and the
  // earlier-of-two-clocks expression the Prisma store writes for it; they measure 65_875 and 19_542.
  // 65_916 (server) is the measured size plus 30: the bundle measures 65_886, which includes the object log events and their catalog.
  // 67_962 (server) is the measured size plus 30: the bundle measures 67_932.
  // 68_000 (server) is the measured size plus 30: the bundle measures 67_970, which includes the guard that settles a bounded wait and releases a hold when a host rejects with a value whose type cannot be read.
  // 68_107 (server) is the measured size plus 30: the bundle measures 68_077.
  // 69_869 (server) is the measured size plus 30: the bundle measures 69_839.
  // 70_206 (server) is the measured size plus 30: the bundle measures 70_176, which includes the store the guard hands its state to the interceptor in.
  // 70_658 (server) is the measured size plus 30: the bundle measures 70_628, which includes the capability contribution.
  // 70_688 (server) is the measured size plus 30: the bundle measures 70_658.
  // 71_206 (server) is the measured size plus 30: the bundle measures 71_176, which includes the optional actor of the admin calls, its checks, and the replay signal of a wallet write.
  // 73_421 (server) is the measured size plus 30: the bundle measures 73_391, which adds the two credit conversions of `./shared` (`nanoUsdToCredits`, `creditsToNanoUsd`) that the server entry re-exports.
  // 73_015 (server) is the measured size plus 30: the bundle measures 72_985, which includes the refusal of a next-price answer that is not a date, and includes the scheduling of a price, its plan, its audit event, the rate the store decides inside its lock, the rate cache's interval for a row, a miss and a fallback row with the reads that find it, and the refusal of a store without the locked upsert or the next-price read, and the change counter that keeps a fill begun before a registry change from installing its answer.
  // 73_957 (server) is the measured size plus 30: the bundle measures 73_927, which includes the column kinds of the usage report export and the shared CSV cell writer, the audit hook of the admin subpath and its token, the four reserved error codes of the admin reads (`AI_TOKENS_INVALID_QUERY`, `AI_TOKENS_LIMIT_EXCEEDED`, `AI_TOKENS_NOT_SUPPORTED`, `AI_TOKENS_FEATURE_DISABLED`) with their statuses and messages, and the three exports the budget reads take (`windowStartFor`, `resetsAtFor`, `buildStatus`).
  // The 73_957 above was set against a measure of 73_927; the bundle at 1.6.1 measures 73_935, so that budget left 22 bytes and not 30.
  // 73_982 (server) is the measured size plus 30: the bundle measures 73_952, which includes the line feed as a start of a formula in the shared CSV cell writer.
  { name: 'server (NestJS module + services)', path: 'dist/server/index.mjs', brotli: 73_982 },
  // 6_378 (shared) is the measured size plus 30: the bundle measures 6_348, which adds the two credit conversions (`nanoUsdToCredits`, `creditsToNanoUsd`) with their argument checks.
  // 5_933 (shared) is the measured size plus 30: the bundle measures 5_903.
  // The server, prisma and redis budgets also hold the refusal of an id that carries a lone surrogate, at each place an id reaches a hash, a lock or a key.
  // 3_830 (redis) is the measured size plus 30: the bundle measures 3_800, which includes the decrement script that keeps the key's TTL and runs on a Redis at its memory limit, and the TTL a refused first increment gets.
  // 6_533 (shared) is the measured size plus 30: the bundle measures 6_503, which adds the four reserved error codes of the admin reads to the code catalog.
  {
    name: 'shared (types + normalizers + cost math)',
    path: 'dist/shared/index.mjs',
    brotli: 6_533
  },
  // 21_592 (prisma) is the measured size plus 30: the bundle measures 21_562, which includes the SQL `GROUP BY` of `summarize`.
  // 21_877 (prisma) is the measured size plus 30: the bundle measures 21_847, which includes the note that the plain upsertPrice is for seeding and fixtures, and includes the next-price read,  the replay signal a wallet write gives the service and the history read the price rule runs on inside the lock and the plain upsertPrice write beside the port method.
  { name: 'prisma (store adapter)', path: 'dist/prisma/index.mjs', brotli: 21_877 },
  { name: 'redis (budget counter)', path: 'dist/redis/index.mjs', brotli: 3_830 },
  // 3_612 is the measured size of the observability subpath (3_582) plus 30.
  {
    name: 'observability (metrics, health, spans)',
    path: 'dist/observability/index.mjs',
    brotli: 3_612
  },
  // 12_135 is the measured size of the admin subpath (12_105) plus 30: it holds the exports (the CSV and JSON text with its formula guard, the capped read of every page, and the single read of the usage groups) and, before them, the budget reads (the window each budget is in, the cursor of its listing) and the price reads, and before them the wallet reads, the opaque cursor, the views and the money text, and the usage reads (the summary with its grouping, ordering and paging, the record view, and the validation of their filters).
  // 12_269 is the measured size of the admin subpath (12_239) plus 30: it adds to the above the slice of an export in its audit event (the owner, the window, the kinds, the dimensions, the scope and the filters), read again through the same checks as the read itself.
  // 12_353 is the measured size of the admin subpath (12_323) plus 30: it adds to the above the plan of an export, which reads each member of the parameters once, by name, before the store is read and builds both the read and the audit event from those copies, so a getter, an inherited member or an edit made while the export runs cannot make the event name another slice than the rows.
  { name: 'admin (read-only views)', path: 'dist/admin/index.mjs', brotli: 12_353 },
  // 1_569 is the measured size of the price snapshot plus 30. It grows with model coverage: a change that adds rows raises it.
  { name: 'prices (data-only snapshot)', path: 'dist/prices/index.mjs', brotli: 1_569 }
]

let failed = false

// `PACKAGE_TARBALL` names the tarball a release gate has already packed: the bundles are read from the
// file that is published, not from `dist/`.
const TARBALL = process.env['PACKAGE_TARBALL']

/**
 * Reads one built artifact, from the tarball when there is one, else from the working tree.
 * @param {string} path Path of the artifact relative to the package root.
 * @returns {Buffer} The file content. Throws when the artifact is missing.
 */
function readArtifact(path) {
  if (TARBALL === undefined || TARBALL === '') return readFileSync(path)
  return execFileSync('tar', ['-xzOf', TARBALL, `package/${path}`], {
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore']
  })
}

/**
 * Compute the brotli-compressed byte length of a built bundle.
 * @param {string} path Path to the bundle file.
 * @returns {number | null} Compressed size in bytes, or null when the file is missing.
 */
function brotliSize(path) {
  let raw
  try {
    raw = readArtifact(path)
  } catch {
    return null
  }
  return brotliCompressSync(raw, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY }
  }).length
}

for (const { name, path, brotli: budget } of BUDGETS) {
  const size = brotliSize(path)
  if (size === null) {
    console.error(`✖ ${name} — ${path} missing (run "pnpm build" first)`)
    failed = true
    continue
  }
  const ok = size <= budget
  console.log(
    `${ok ? '✔' : '✖'} ${name} — ${size} B brotli / ${budget} B budget (${ok ? 'within budget' : 'OVER BUDGET'})`
  )
  if (!ok) failed = true
}

if (failed) {
  console.error('Bundle size budget exceeded.')
  process.exit(1)
}

console.log('All bundles within budget.')
