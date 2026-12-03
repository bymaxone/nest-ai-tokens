# Mutation Testing Results — @bymax-one/nest-ai-tokens

> **Gate**: break 95 · **Result**: ✅ PASS · **Score**: `100.00`% · **Run**: full suite, `concurrency: 1`, Stryker 9.6.1 + Jest runner + TypeScript checker.

This document records the release mutation-testing run for `v0.1.0` and justifies every surviving (intentionally-ignored) mutant. See [`mutation_testing_plan.md`](./mutation_testing_plan.md) for configuration, critical targets, and exclusions.

## Summary

| Metric | Count |
|---|---|
| Mutants generated | 3,447 |
| Killed | 1,425 |
| Timeout (killed) | 2 |
| **Survived** | **0** |
| No coverage | 0 |
| Ignored (compile error) | 1,547 |
| Ignored (justified equivalents) | 473 |
| **Mutation score** | **100.00%** (break 95) |

Every mutant is accounted for: it is either **killed** by a test that asserts the mutated behavior would be wrong, or **ignored**. The production source under `src` carries no inline `// Stryker disable` directive today: a mutant is ignored only when the TypeScript checker discards it (compile error) or when its file is outside `mutate` (see `stryker.config.json` and `src/stryker-scope.data.ts`). The break threshold is the one in `stryker.config.json`.

A directive that is added to production source must follow the grammar Stryker parses — `// Stryker disable next-line <Mutator[,Mutator]>: <reason>` — with the whole reason on the directive line. Stryker captures the reason only after the colon and only to the end of that line; written any other way the mutant is still silenced but the report shows the fallback text `Ignored using a comment`, and the justification never reaches the reader. `pnpm check:mutants` enforces this, and also rejects a mutator name Stryker does not know, which would silence nothing at all.

The `Ignored (compile error)` mutants are discarded by Stryker's TypeScript checker before execution: under the project's strict compiler settings (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) many mutations produce uncompilable code and cannot represent a real defect.

## Provably-equivalent survivors (historical record of the first run)

The following mutants could not be killed by any unit test at the first run because the mutation was behavior-preserving. They were justified with inline directives then; the current source holds none, so this section records the reasoning of that run, not a list of directives to look for.

### Redundant defensive guards — the invalid input throws downstream anyway

| Location | Mutator(s) | Why it is equivalent |
|---|---|---|
| `shared/pricing/money.ts` `floatUsdToNanoUsd` guard | ConditionalExpression, BlockStatement | A non-finite `usd` still throws `RangeError` downstream via `BigInt(NaN)` / `BigInt(Infinity)`. Bypassing or emptying the `Number.isFinite` guard is behavior-preserving (same error type); the message is not part of the contract. |
| `shared/pricing/money.ts` `formatNanoUsd` decimals guard | 4× ConditionalExpression, 2× LogicalOperator, BlockStatement | Any invalid `decimals` independently throws `RangeError` downstream via `10n ** BigInt(9 - decimals)` (negative exponent) or `BigInt(9 - decimals)` (non-integer). The bounds guard is a redundant fast-path; removing it preserves the observable `RangeError`. |
| `server/services/hold-support.ts` `isNormalizedUsage` object guard | ConditionalExpression (`typeof usage !== 'object' → false`) | A non-object / non-null value is still rejected by the downstream `typeof candidate.provider !== 'string'` check, so `isNormalizedUsage` still returns `false`. The non-equivalent variants of this guard are killed by the direct spec. |
| `server/services/hold-support.ts` `isNormalizedUsage` field guard | ConditionalExpression (`typeof candidate[field] === 'number' → true`) | A non-number field still fails the `Number.isFinite(candidate[field])` operand, so `.every(...)` returns `false`. Equivalent. |

### Boundary-at-zero and null-cast no-ops

| Location | Mutator | Why it is equivalent |
|---|---|---|
| `server/streaming/stream-usage-collector.ts` `asRecord` | ConditionalExpression (`value !== null → true`) | For a `null` value, `typeof value === 'object'` is true but the cast still yields `null`, so `asRecord(null)` returns `null` regardless. |
| `server/services/metering.service.ts` `finalizeCaptureUsage` fallback override | ConditionalExpression (`hold.estimatedTokens > 0 → true`) | The override runs only when `finalized.inputTokens === 0`; at `estimatedTokens === 0` it sets `inputTokens` back to `0`, unchanged. (The `> 0` vs `>= 0` `EqualityOperator` variant on the same line is equivalent for the same reason; both share one directive.) The real override path is covered by the aborted-stream / hold-estimate specs. |
| `shared/utils/idempotency.ts` `canonicalize` null/undefined shortcut | ConditionalExpression (`value === undefined → false`) | Dropping the `undefined` operand still routes `undefined` through every subsequent type check to the final `return 'null'`, producing the identical canonical form. |

## Coverage gaps closed — mutants killed by strengthened tests

The following mutants originally survived because a test *exercised* the code but did not *assert* the mutated behavior would be wrong. Each is now killed by a targeted assertion.

| Location | Mutator | Killing test |
|---|---|---|
| `server/enforcement/metering.interceptor.ts` `extractUsage` | ConditionalExpression (`usage === null → false`) | *rejects an explicitly null extracted usage with USAGE_MALFORMED* — a `{ usage: null }` result slips past the mutated guard into `record()`, which throws a different code. |
| `server/services/pricing.service.ts` longest-prefix resolution | ConditionalExpression (`candidate.length > bestLength`) | *keeps the longest prefix when a shorter candidate is iterated last* — seeds the longer prefix first so `→ true` wrongly picks the shorter last candidate and `→ false` returns null. |
| `server/services/usage-report.service.ts` `serialize` conversion flag | ConditionalExpression (`fx !== undefined → true`) | *omits converted columns for a non-USD currency when no fx function is provided* — BRL + undefined `fx` must emit no conversion columns. |
| `shared/utils/idempotency.ts` `canonicalize` boolean branch | ConditionalExpression (`typeof value === 'boolean' → false`) | *distinguishes boolean values from null and from each other* — a boolean must not collapse to the `'null'` sentinel. |

### Best-effort `catch` bodies — killed with logger-spy tests

Stryker 9.6.1 does not honor `// Stryker disable next-line` on a **catch-clause body** `BlockStatement`. Rather than rely on a non-functional directive, these swallow-and-warn catch blocks are killed by forcing the inner awaited operation to reject and asserting `Logger.prototype.warn` fired (emptying the catch skips the warn). The inner `StringLiteral` message-line directives are retained (those *do* work).

| Location | Killing test |
|---|---|
| `server/services/metering-effects.ts` `compensateHold` wallet-refund catch | *does not throw when the rollback wallet refund fails* |
| `server/services/metering-effects.ts` `compensateHold` budget-release catch | *does not throw when the rollback budget release fails* |
| `server/services/metering-effects.ts` `reverseEffects` wallet-refund catch | *does not throw when the wallet refund fails during reversal* |
| `server/services/metering-effects.ts` `reverseEffects` budget-release catch | *does not throw when the budget release fails during reversal* |
| `server/services/budget.service.ts` `rotateWindow` counter-reset catch | *resets counter keys on rotation* |
| `server/services/budget.service.ts` `adjustCounter` catch | *logs a counter failure without throwing* |
| `server/services/budget.service.ts` `decrCounters` rollback catch | *rolls back a sibling counter on a partial multi-budget failure* |

## Notes

- **Deterministic clock in wallet tests.** Two hold-lifecycle tests originally froze the injected clock at real `new Date()` *before* seeding a wallet grant, whose `effectiveAt` is stamped from the real clock. Under load the grant could read as not-yet-effective and the hold's `conditionalDebit` flaked. Both now freeze the clock one hour ahead (matching the sibling expiry test), so the grant is always effective — the mutant-killing intent (pinning `ttlSeconds × 1000` vs `÷ 1000`) is preserved because each test reassigns the clock to a `record.createdAt`-relative instant afterward.
- **Production code is comment-only.** Reaching the gate never changed production logic or values; at that run only inline `// Stryker disable next-line` directives were added (and non-functional catch-body directives removed in favor of tests). No money path acquired `parseFloat`/`toFixed`/float arithmetic.

_Run reproduced with `pnpm mutation` (single suite, `concurrency: 1`)._

---

## Re-run — 2026-08-06

| Metric              | Value            |
| ------------------- | ---------------- |
| **Mutation score**  | **100.00 %**  |
| Surviving mutants   | 0               |
| Break threshold     | 95 % -> PASS     |

No change to the score, but a regression was found and corrected during this pass.

A commit earlier in the sweep reformatted `metering.interceptor.ts` while adding explicit DI
tokens. The file was written with each suppressed expression on ONE long line directly under its
`// Stryker disable next-line` directive, which is what `next-line` covers — this package has no
`format` script and CI declares `run-format-check: false` precisely because that layout is
deliberate. Reformatting split those lines into blocks, so each mutant moved three or four lines
below a directive that only reaches the next one. Eight suppressions stopped applying in silence
and the score fell to 99.44 without anything reporting it.

The file was restored to its committed layout and the change reduced to the two decorators it was
actually about.

Every equivalence claim in this section was checked by running the mutant, not by reading it.
Where a `// Stryker disable next-line` directive was found not to apply — above a `} catch {`, a
`.replace()` inside a method chain, a multi-line `sort(...)` argument, or anywhere inside a
builder chain — it was replaced with the block `disable`/`restore` form, or, where that does not
work either, with a plain comment at the line so the reasoning is visible rather than silently
ineffective.

---

## RuntimeError mutants — spec shapes that hide an assertion kill

Stryker counts a mutant as `RuntimeError` when any suite of its run fails to run or takes the process down. The mutant is detected,
but no assertion measured it. These rules keep the specs from producing that outcome; each one is a guard or a pattern, not a
convention to remember:

- **No package code while a spec file loads.** A call of package code at module scope, in a `describe` body or in an `it.each`
  table runs outside every test. When a mutant makes it throw, the whole file fails to run. Build such fixtures in `beforeAll`, in
  the test, or as a thunk in the table. `test/tooling/spec-load-calls.spec.ts` scans every spec and fails on such a call.
- **A promise a test holds is heard when it is created.** When an `expect` runs between creating a promise and awaiting it, a
  failed `expect` would leave the promise unhandled. `heard()` (`test/fakes/settled.ts`) attaches a handler through the engine's
  own `then`, and the test's later `await` still sees the rejection. Do not use it where the point of the test is that the library
  hears the promise.
- **No `process.on('unhandledRejection')` in a spec.** Inside a spec, `process` is Jest's sandbox copy, so that listener never
  fires. Jest itself fails the test whose async context left a rejection unhandled, or the file when no test owns it.
  `test/tooling/jest-unhandled-attribution.spec.ts` pins this in a child Jest run.
- **A client the store created ends inside the test.** The test waits for those clients to end before it
  returns. A rejection that a mutant leaves unheard then lands while the test runs, and fails it, instead of crashing the worker
  after the file ends.
- **A forged `then` settles.** A promise given a `then` of its own, to check that the library refuses it, has that `then` settle.
  A mutant that waits for it then fails by assertion instead of timing out.

A mutant whose src code runs while the module loads (a capture of built-ins, a table computed at import) fails every suite that
imports it. That is a `RuntimeError` no spec can turn into an assertion kill.
