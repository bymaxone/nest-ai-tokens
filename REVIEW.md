# Review instructions

This repository is `@bymax-one/nest-ai-tokens`: AI token metering and usage-based billing for
NestJS. It holds money, an append-only ledger and tenant data.

## What Important means here

Reserve 🔴 Important for findings that would break behavior, mis-bill, leak data or block a
rollback: incorrect logic, injection, a query that crosses tenants, credentials, PII or prompt
text in logs, and a migration that is not backward compatible. Style, naming and refactoring
suggestions are Nit at most, with the exceptions under "Escalations".

A bug finding states its trigger (input or state, command, wrong result) and cites a file and a
line read in this tree. Behavior already present at the merge base belongs to another change.

## Escalations

Treat these as 🔴 Important even though they look stylistic:

- A new exception of any kind: `eslint-disable`, `@ts-ignore`, `@ts-expect-error`,
  `@ts-nocheck`, `as any`, `as unknown as <T>` hiding a type error, `istanbul ignore`,
  `Stryker disable`, a skipped test, a new baseline or exclusion entry, a scanner ignore.
- A gate made weaker in its own configuration: a deleted lint rule, a lower coverage or
  mutation threshold, a wider ignore glob, a CI job that may now be skipped or fail silently.
- Hardcoded credentials, API keys or tokens anywhere, test fixtures included.
- `--no-verify` or `--skip-checks` added to a script or hook.

## Cap the nits

Report at most 5 Nits per review; if you found more, say "plus N similar items" in the summary.
After the first review round on a PR, suppress new Nits and post Important findings only. Lead
the summary with the finding counts per severity.

## Do not report

- Anything CI already enforces: lint, type errors, size and coverage thresholds.
- Generated files, lockfiles (`pnpm-lock.yaml`), vendored code and build output.
- Test-only code that intentionally breaks production rules, such as hostile-input fixtures.
- Gated coverage gaps (a separate gate).
- Pinning `bymaxone/.github` reusable workflows to a commit SHA: they use the `@v1` alias on
  purpose. Third-party actions are pinned by SHA, and so is the `agents-sync` reusable.
- A major version bump for a breaking change: until the API is declared stable, breaking
  changes ship in minor and patch releases with a migration note in `CHANGELOG.md`.

## Always check

Money

- Every stored or computed monetary value is `bigint` nano-USD. `number` arithmetic,
  `parseFloat` or `toFixed` on a money path is a defect even when a test round-trips it. A
  provider's float cost enters through `floatUsdToNanoUsd`; output leaves through
  `formatNanoUsd`, `toJsonSafe` or a `bigint`'s `toString()`. The one `number` form is the
  `credits` figure of a balance read, a display value that nothing computes money from.

Ledger

- The ledger is append-only: no `DELETE`, and no `UPDATE` of a posted row's amounts. A
  correction is a compensating record. The one change a posted row takes is the reversal
  annotation, and a record is reversed once.
- A status change is conditional on the status it expects, so a concurrent writer loses.
- `capture()` is idempotent by contract; a "already captured?" guard at a call site is a bug.

Enforcement

- No budget row means unlimited; `limit = 0` is no headroom. `?? 0` or `|| 0` on a limit
  turns the first into the second.
- A record with `isSystemCost: true` is stored and reported but never consumes wallet balance
  or budget.
- `scopeResolver` reads only the host's verified auth context. An identity or tenant taken from
  a request body or query is a defect, however well it is typed.

Data

- Prompt and completion text never reaches a ledger field, an event payload, a log, an error
  message or a telemetry span. The only path is the opt-in content store.
- A key or digest built from two or more variable fields keeps the boundary between them.

Package

- `dependencies` in `package.json` stays empty; hosts bring peers. `src/` imports no provider
  SDK: normalizers take plain objects.
- `src/shared` imports no NestJS, Prisma or ioredis, and no Node built-in.
  `src/prices` takes only types from `src/shared`.

Text

- Everything published is English, `docs/` included. No AI attribution in commits, pull
  requests or code.
- A comment states a constraint that still holds, never history, a plan, a task or a review
  round. A test title claims only what its assertions establish.
