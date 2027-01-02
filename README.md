<p align="center">
  <img src="https://img.shields.io/badge/%40bymax--one-nest--ai--tokens-000000?style=for-the-badge&logo=nestjs&logoColor=E0234E" alt="@bymax-one/nest-ai-tokens" />
</p>

<h1 align="center">@bymax-one/nest-ai-tokens</h1>

<p align="center">
  <strong>AI token metering and usage-based billing for NestJS</strong><br />
  <sub>9 Provider Normalizers · Exact bigint nano-USD · Append-only Ledger · Hash-chain Integrity · Prepaid Wallets · Budgets · Streaming · Zero Runtime Dependencies</sub>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@bymax-one/nest-ai-tokens"><img src="https://img.shields.io/npm/v/@bymax-one/nest-ai-tokens?style=flat-square&colorA=000000&colorB=000000" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@bymax-one/nest-ai-tokens"><img src="https://img.shields.io/npm/dm/@bymax-one/nest-ai-tokens?style=flat-square&colorA=000000&colorB=000000" alt="npm downloads" /></a>
  <a href="https://github.com/bymaxone/nest-ai-tokens/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/bymaxone/nest-ai-tokens/ci.yml?branch=main&style=flat-square&colorA=000000&label=CI" alt="CI status" /></a>
  <a href="https://github.com/bymaxone/nest-ai-tokens/actions/workflows/ci.yml"><img src="https://img.shields.io/badge/coverage-100%25-brightgreen?style=flat-square&colorA=000000" alt="coverage" /></a>
  <a href="https://github.com/bymaxone/nest-ai-tokens/blob/main/docs/mutation_testing_results.md"><img src="https://img.shields.io/badge/mutation-100%25-brightgreen?style=flat-square&colorA=000000" alt="mutation score" /></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/bymaxone/nest-ai-tokens"><img src="https://api.scorecard.dev/projects/github.com/bymaxone/nest-ai-tokens/badge?style=flat-square" alt="OpenSSF Scorecard" /></a>
  <a href="https://www.bestpractices.dev/projects/17672"><img src="https://www.bestpractices.dev/projects/17672/badge" alt="OpenSSF Best Practices" /></a>
  <a href="https://github.com/bymaxone/nest-ai-tokens/blob/main/LICENSE"><img src="https://img.shields.io/github/license/bymaxone/nest-ai-tokens?style=flat-square&colorA=000000&colorB=000000" alt="license" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-26%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js" /></a>
</p>

<p align="center">
  <a href="https://github.com/bymaxone/nest-ai-tokens">GitHub</a> ·
  <a href="https://github.com/bymaxone/nest-ai-tokens/issues">Issues</a> ·
  <a href="#-quick-start">Quick Start</a> ·
  <a href="#-api-reference">API Reference</a> ·
  <a href="https://github.com/bymaxone/nest-ai-tokens-example">Example App</a>
</p>

---

## ✨ Overview

`@bymax-one/nest-ai-tokens` meters AI usage and bills it, in-process. Instead of assembling a
proxy for enforcement, a ledger for accounting, a price table for rating and a wallet for
prepaid credit — four systems that must agree on what a call cost — you install one library
and get all of it behind a NestJS guard and interceptor.

The library has **zero direct dependencies**. NestJS, Prisma, `ioredis` and the event emitter
arrive as peer dependencies, and the optional ones are never imported unless the feature that
needs them is enabled. OpenTelemetry is not a dependency at all: you hand the library a sink.

---

## 🔥 Features

### 📊 Metering

- ✅ **Nine provider normalizers** — OpenAI Chat, OpenAI Responses, OpenAI-compatible (DeepSeek / xAI /
  Groq / Azure), Anthropic, Gemini, Bedrock Converse, Mistral, OpenRouter and the Vercel AI SDK, folded
  into one usage shape; they read plain objects, so no provider SDK is a dependency
- ✅ **Every billing dimension** — cached, reasoning, audio and image units, and the write/read split
- ✅ **Streaming capture** — `StreamUsageCollector` prefers the provider's final usage and can count the
  output itself when a stream is cut short

### 💰 Money & Ledger

- ✅ **Exact `bigint` nano-USD** on every persisted amount; no float arithmetic on a money path
- ✅ **Point-in-time rating** — priced at the rate in effect at the call timestamp, never re-rated
- ✅ **Append-only ledger** — corrections are compensating records; nothing is updated in place
- ✅ **Hash-chain integrity** — optional per-entry chain, so a row edited in the database is detectable
- ✅ **Markup as configuration** — a fixed multiplier or a per-call `IMarkupPolicy`

### 🛡️ Enforcement

- ✅ **Hold → capture lifecycle** — the guard holds spend before the handler runs when an estimate is
  declared; the interceptor settles it to actuals afterwards
- ✅ **Multi-dimension budgets** — spend, tokens and operation count per scope per window, hard or
  soft; the optional `RedisBudgetCounterStore` checks and increments in one
  Lua script
- ✅ **Prepaid wallets** — grant / debit / refund / adjust entries with a configurable burn order
  (expiry, priority, FIFO)

### 🧩 Developer Experience

- ✅ **Subpaths** — see [Subpath Exports](#-subpath-exports)
- ✅ **Usage reports** — by scope, feature, model or date, with currency conversion and CSV or JSON export
- ✅ **Typed events** — emitted over `@nestjs/event-emitter`, optional
- ✅ **OpenTelemetry** — an optional `ITelemetrySink` port for `gen_ai.*` signals, never carrying prompt
  or completion text; the library imports no OpenTelemetry package
- ✅ **Typed end to end** — TypeScript `strict`, zero `any`

---

## 📦 Subpath Exports

| Subpath                                   | What it contains                                                                   | Runtime deps                                                                           |
| ----------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `@bymax-one/nest-ai-tokens`               | Dynamic module, services, guard, interceptor, decorators, collector, ports, errors | NestJS (peer)                                                                          |
| `@bymax-one/nest-ai-tokens/shared`        | Normalizers, pure cost math, types, catalogs, error codes                          | Zero                                                                                   |
| `@bymax-one/nest-ai-tokens/prices`        | `MODEL_PRICES_SEED` — pinned price snapshot (data-only, large; imported lazily)    | Zero                                                                                   |
| `@bymax-one/nest-ai-tokens/prisma`        | `PrismaAiTokensStore` — the official PostgreSQL adapter                            | Your Prisma client                                                                     |
| `@bymax-one/nest-ai-tokens/redis`         | `RedisBudgetCounterStore` — optional fast budget counter                           | `ioredis` (peer)                                                                       |
| `@bymax-one/nest-ai-tokens/observability` | Prometheus metrics, readiness indicator, OpenTelemetry spans                       | `@bymax-one/nest-core`, `@prometheus-io/client`, `@opentelemetry/api` (optional peers) |
| `@bymax-one/nest-ai-tokens/admin`         | Admin views (read-only) and validated actions (wallet, budget and price)           | Zero (reads the main entry)                                                            |

> The `./shared` subpath is framework-free and edge-safe — use it in frontends, workers, and edge functions that must not pull NestJS.

---

## 🚀 Quick Start

### 1 — Install

```bash
npm i @bymax-one/nest-ai-tokens
```

Required peers (if not already present):

```bash
npm i @nestjs/common @nestjs/core reflect-metadata rxjs
# Persistence:
npm i @prisma/client
# The client is opened through a driver adapter:
npm i @prisma/adapter-pg
```

> **Prisma 7.** Open the client through a driver adapter,
> `new PrismaClient({ adapter: new PrismaPg({ connectionString }) })`, with the datasource `url` in
> `prisma.config.ts`. `PrismaAiTokensStore` receives whatever client you built, and imports nothing
> from `@prisma/client` itself.

> **Known limit.** The type declarations of `ioredis` 6.1.0 import `redis-errors`, which ships no types, so a project that
> compiles them with [`skipLibCheck`](https://www.typescriptlang.org/tsconfig/#skipLibCheck) off and `noImplicitAny` on
> reports `TS7016` inside `ioredis`. Add the types with `npm i -D @types/redis-errors`, or set `skipLibCheck` to `true`.

#### Create the tables

`PrismaAiTokensStore` needs its tables, and the package ships what creates them, inside the
installed package:

- `node_modules/@bymax-one/nest-ai-tokens/dist/prisma/migrations/0001_init.sql` — the SQL for the
  base tables. Apply it with `psql -f` or `prisma db execute --file` before the first boot.
- `node_modules/@bymax-one/nest-ai-tokens/dist/prisma/migrations/0002_budget_applications.sql` — the
  last two tables, which record each budget movement under what caused it and the attempts that hold it, so that a retry
  moves nothing a second time. Apply it after `0001_init.sql`; an existing database needs only this one.
- `node_modules/@bymax-one/nest-ai-tokens/dist/prisma/migrations/0003_effects_owed.sql` — one table, `ai_usage_effects_owed`,
  beside the ledger: the effects-owed marker that lets the settlement sweep find a capture, a release or a reversal whose
  wallet and budget legs never ran. Apply it before you update the package: the new code writes a marker row in the same
  statement as a transition. It is additive, touches no existing table, and its header documents the rollback.
- `node_modules/@bymax-one/nest-ai-tokens/dist/prisma/migrations/0004_wallet_entry_order.sql` — columns only: a per-wallet
  entry sequence (`ai_wallets.entrySeq`, `ai_wallet_entries.seq`), the balance an entry left (`balanceAfterNanoUsd`) and the
  debit a refund restored (`refundsEntryId`). Apply it before you update the package: the new code writes these columns.
  It is additive and does not rewrite a row; the columns are added in an instant, and its header documents the rollback.
- `node_modules/@bymax-one/nest-ai-tokens/dist/prisma/migrations/0005_wallet_entry_order_indexes.sql` — the indexes and the
  foreign key that go with 0004, kept apart because they lock writes while they build. Apply it after 0004, in a quiet
  period on a large ledger; its header says how to build the indexes with `CONCURRENTLY` by hand instead.
- `node_modules/@bymax-one/nest-ai-tokens/dist/prisma/migrations/0006_pending_holds_and_budget_order_indexes.sql` — two
  indexes, no column: the pending holds of a wallet owner (what its held amount sums) and a tenant's budgets in their listing
  order. The store is correct without them and only reads more rows. Apply it after 0005, in a quiet period on a large ledger: run as one transaction (a
  migration tool, `psql --single-transaction`), it keeps writes to `ai_usage_records` blocked until the second index is done too (reads are not blocked); its
  header says how to build them with `CONCURRENTLY` by hand instead.
- `node_modules/@bymax-one/nest-ai-tokens/dist/prisma/migrations/0007_budget_managed_by.sql` — one nullable column,
  `ai_budgets.managedBy`, with no default, no check and no index, so no row is rewritten and the column is added in an instant.
  Apply it before you update the package: the new code reads the column. Its header documents the rollback.
- `node_modules/@bymax-one/nest-ai-tokens/dist/prisma/schema.prisma.fragment` — the same models
  for merging into your own Prisma schema if you manage migrations with `prisma migrate`.

The SQL also creates two partial indexes (exactly one open price row per model, and a fast scan
of pending holds) that a Prisma schema cannot express. If you migrate from the fragment, add them
yourself. Every date-time column is `TIMESTAMP(3)` without a time zone and the store reads and
writes it as UTC; keep it that way, since a column changed to `timestamptz` is read in the session's
zone.

### 2 — Register the module

```typescript
import { Module } from '@nestjs/common'
import { BymaxAiTokensModule } from '@bymax-one/nest-ai-tokens'
import { PrismaAiTokensStore } from '@bymax-one/nest-ai-tokens/prisma'

@Module({
  imports: [
    BymaxAiTokensModule.forRootAsync({
      imports: [PrismaModule],
      inject: [PrismaService],
      useFactory: (prisma: PrismaService) => ({
        store: new PrismaAiTokensStore(prisma),
        // The resale lever — end-users pay 4× provider cost:
        markup: 4.0,
        wallets: { creditRateNanoUsd: 5_000_000_000n }, // 1 credit = $5
        budgets: { defaultPolicy: 'block', alertThresholds: [0.8, 1.0] },
        // Required whenever `budgets` is on: the module refuses to boot without it. Read the caller
        // from your verified auth context, never from the request body or query.
        scopeResolver: (ctx) => {
          const { user } = ctx
            .switchToHttp()
            .getRequest<{ user: { tenantId: string; id: string } }>()
          return {
            tenantId: user.tenantId,
            scope: { type: 'user', id: user.id },
            feature: 'workout.generate'
          }
        },
        pricing: { seedFromSnapshot: true } // seed price table on first boot
      })
    })
  ]
})
export class AppModule {}
```

Without a `scopeResolver`, enabling `budgets` fails at boot with `AI_TOKENS_INVALID_CONFIG`
(`BudgetGuard requires options.scopeResolver to resolve the caller scope`).

### 3 — Record usage (post-hoc, observe-only)

```typescript
import { Injectable } from '@nestjs/common'
import { MeteringService, providerPresets } from '@bymax-one/nest-ai-tokens'
import { deriveIdempotencyKey } from '@bymax-one/nest-ai-tokens/shared'

@Injectable()
export class WorkoutAiService {
  constructor(
    private readonly metering: MeteringService,
    private readonly openai: HostOpenAi // your own provider client
  ) {}

  async generate(tenantId: string, userId: string, jobId: string) {
    const res = await this.openai.chat.completions.create({ model: 'gpt-5-mini', messages: [] })
    await this.metering.record({
      usage: res, // the whole response: the normalizer reads its `model` and `usage`
      preset: providerPresets.openaiChat,
      context: {
        tenantId,
        scope: { type: 'user', id: userId },
        feature: 'workout.generate',
        idempotencyKey: deriveIdempotencyKey({ jobId }) // retry-safe
      }
    })
    return res.choices[0]?.message.content
  }
}
```

A retry with the same `idempotencyKey` and request returns the stored record and repeats nothing:
no second event, metric, budget or wallet movement. The price, the markup and a defaulted
`occurredAt` are not compared (a provider-reported cost is), so a retry after a price change returns the original cost. A different
request, or a key held by a hold not yet captured, fails with `AI_TOKENS_IDEMPOTENCY_CONFLICT`;
`enforce` is part of the request, so set it in your own code, never from a caller-controlled field.
Calls with one key are serialized within an instance only. With `enforce: true` the budget and the
wallet are charged before the record is written, so a call they refuse leaves no record and a retry of it is
decided afresh; a record that exists was enforced, and its replay charges nothing more.
An idempotency key identifies one call shape: reusing it across `hold()` and `record()`, or across payers or scopes,
is refused with a conflict, and the attempt that loses refunds its own debit; the one exception is a hold that was
already captured, which a `record()` with its key cannot tell from a record.

### 4 — Enforced metering via guard + interceptor

```typescript
import { Controller, Post, Get, Body, UseGuards, UseInterceptors, Req } from '@nestjs/common'
import {
  BudgetGuard,
  MeteringInterceptor,
  Meter,
  RequireBudget,
  MeteringService,
  toJsonSafe,
  providerPresets
} from '@bymax-one/nest-ai-tokens'
import { AiService } from './ai.service' // your wrapper over the provider SDK

@Controller('ai')
@UseGuards(BudgetGuard)
@UseInterceptors(MeteringInterceptor)
export class AiController {
  constructor(
    private readonly metering: MeteringService,
    private readonly ai: AiService
  ) {}

  @Post('summarize')
  @RequireBudget({
    scope: 'tenant',
    // Name the provider and the model: the settle prices the call with the hold's own. A bare `{ tokens }` or `{ amountNanoUsd }`
    // estimate settles on `context.baseModel` instead (a model listed for the preset's provider), and with none, or with no preset, the guard refuses it under strict pricing on a rate-table mode
    // when the price list has no price for that provider and model (with `pricing.strict: false` it is recorded at 0 USD).
    estimate: {
      provider: 'anthropic',
      model: 'claude-opus-4',
      operation: 'chat',
      inputTokens: 2_000,
      maxOutputTokens: 1_000
    }
  })
  @Meter({
    feature: 'doc.summarize',
    scope: 'tenant',
    preset: providerPresets.anthropic,
    // The anthropic normalizer reads the whole provider response (its `usage` and its `model`), so extract that, not `result.usage`.
    extract: (result) => (result as { response: unknown }).response,
    exposeHeaders: true
  })
  async summarize(@Body() dto: { content: string }) {
    // Guard checks budget and places a hold; interceptor settles it with the handler's actual usage.
    return this.ai.summarize(dto.content) // returns { summary, response }, `response` being the provider's own response
  }

  @Get('me/usage')
  async myUsage(@Req() req: { user: { tenantId: string; id: string } }) {
    const status = await this.metering.getStatus(req.user.tenantId, {
      type: 'user',
      id: req.user.id
    })
    return toJsonSafe(status) // bigint → decimal strings for JSON serialization
  }
}
```

The guard hands its state to the interceptor in its own store, and sets it as `aiTokens` on a writable first handler
argument (`request.aiTokens` over HTTP) for your handler to read; assigning it changes nothing in what is metered.
The two work over HTTP, RPC, WebSockets and GraphQL, including root resolvers. Your `scopeResolver` receives the
`ExecutionContext` of the transport in use, so read the identity from that transport's verified context
(`switchToRpc()`, `switchToWs()`, or the GraphQL context). `exposeHeaders` sets headers on HTTP only.

---

## ⚙️ Configuration

`BymaxAiTokensModule.forRoot(options)` / `.forRootAsync({ useFactory })` accept `BymaxAiTokensModuleOptions`:

| Option                        | Type                                  | Default          | Purpose                                                                                                                                      |
| ----------------------------- | ------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `store`                       | `IAiTokensStore`                      | — (required)     | Persistence adapter (use `PrismaAiTokensStore`)                                                                                              |
| `scopeResolver`               | `(ctx) => MeteringContext`            | —                | Resolves the caller's scope from the request (required for guard/interceptor)                                                                |
| `ratingMode`                  | `'rate-table' \| 'provider-reported'` | `'rate-table'`   | Default cost rating mode                                                                                                                     |
| `markup`                      | `number \| IMarkupPolicy`             | `1.0`            | The resale multiplier (e.g. `4.0` = 4× provider cost)                                                                                        |
| `currency`                    | `string`                              | `'USD'`          | Presentation currency for reports; persisted money is always nano-USD                                                                        |
| `fx`                          | `(date, currency) => bigint`          | —                | USD → `currency` rate; required when `currency` is not `'USD'`                                                                               |
| `tokenizer`                   | `ITokenizer`                          | —                | Token counter exposed on `BYMAX_AI_TOKENS_TOKENIZER`; `hold()` does not call it                                                              |
| `pricing.strict`              | `boolean`                             | `true`           | Throw `AI_TOKENS_PRICE_NOT_FOUND` when no rate matches; off stores cost 0                                                                    |
| `ledger.hashChain`            | `boolean`                             | `false`          | Per-tenant hash chain over posted records, checked by `verifyChain`                                                                          |
| `wallets.overdraftNanoUsd`    | `bigint`                              | `0n`             | Negative balance a wallet may reach before a debit fails                                                                                     |
| `budgets.failClosed`          | `boolean`                             | `true`           | Keep enforcing the hard ceiling when the counter store is unavailable                                                                        |
| `content.store`               | `IContentStore`                       | — (off)          | Opt-in sidecar for prompt/response text, via `content.mask`; never in the ledger                                                             |
| `pricing.seedFromSnapshot`    | `boolean`                             | `true`           | Add seed rows only for combinations with no price row; never changes a price                                                                 |
| `wallets.creditRateNanoUsd`   | `bigint`                              | `1_000_000_000n` | Exchange rate: 1 credit = this many nano-USD                                                                                                 |
| `wallets.burnOrder`           | `'expiry' \| 'priority' \| 'fifo'`    | `'expiry'`       | Order in which grants are consumed                                                                                                           |
| `budgets.defaultPolicy`       | `'block' \| 'throttle' \| 'allow'`    | `'block'`        | Default enforcement when a budget is exhausted                                                                                               |
| `budgets.alertThresholds`     | `number[]`                            | `[0.8, 1.0]`     | Soft-threshold events at these fractions                                                                                                     |
| `holds.ttlSeconds`            | `number`                              | `3600`           | Spend-hold TTL; the reaper voids expired holds                                                                                               |
| `settlement.enabled`          | `boolean`                             | `true`           | Run the settlement sweep with the reaper                                                                                                     |
| `settlement.graceSeconds`     | `number`                              | `300`            | How long a row's effects may stay owed before the sweep runs them (1 to 2,147,483)                                                           |
| `settlement.retentionSeconds` | `number`                              | `604800`         | How long the record of a budget movement is kept after it was given back or its row ended; must exceed `graceSeconds` and `holds.ttlSeconds` |
| `telemetry.sink`              | `ITelemetrySink`                      | — (off)          | Your OpenTelemetry sink; the library ships none and telemetry is off without it                                                              |
| `telemetry.metrics`           | `boolean`                             | `true`           | Emit token-usage and duration metrics when a sink is present                                                                                 |

The options are checked when the module is configured. `budgets.defaultPolicy`, the `policy` of a budget passed to `upsertBudget`
(checked at that call), and `ratingMode` accept only the values in the table; any other value throws `AI_TOKENS_INVALID_CONFIG`,
naming the option and never the value. A stored budget whose policy is not a documented value is evaluated as `'block'`. An option
set to `null` or `undefined` is left out: it takes its default, or stays off where it has none; `store` is
required and refuses both. A group of options set to `null` is left out too, except `budgets`, `wallets` and `ledger`, and the flag `ledger.hashChain`: leaving
these out switches a limit or a protection off, so they refuse `null` with `AI_TOKENS_INVALID_CONFIG`, because a configuration that
failed to load must not do the same. Leave them out, or set them to `undefined`, to keep the feature off. `scopeResolver` and `fx` must be
functions, `holds` and `wallets` objects, and `ledger.hashChain` a boolean, so a string such as `'false'` is refused, not read as true; a value of
another kind throws `AI_TOKENS_INVALID_CONFIG`, naming the option and never the value.

With `forRootAsync`, the options arrive after the providers are declared, so `WalletService`,
`BudgetService` and `BudgetGuard` are always registered. When the options leave `wallets` or
`budgets` out, the injected object throws `AI_TOKENS_INVALID_CONFIG` on any method call, with a
reason naming the missing block. With `forRoot` they are not registered, so injecting one fails
when the application boots.

---

## 🧩 Providers Matrix

| Provider          | API                               | Normalizer                                                                         |
| ----------------- | --------------------------------- | ---------------------------------------------------------------------------------- |
| OpenAI            | Chat Completions                  | `normalizeOpenAiChatUsage` / `providerPresets.openaiChat`                          |
| OpenAI            | Responses API                     | `normalizeOpenAiResponsesUsage` / `providerPresets.openaiResponses`                |
| OpenAI-compatible | DeepSeek, xAI, Groq, Azure OpenAI | `normalizeOpenAiCompatibleUsage` / `providerPresets.openaiCompatible`              |
| Anthropic         | Messages API                      | `normalizeAnthropicUsage` / `providerPresets.anthropic`                            |
| Google            | Gemini / Vertex AI                | `normalizeGeminiUsage` / `providerPresets.gemini`                                  |
| AWS               | Bedrock Converse                  | `normalizeBedrockConverseUsage` / `providerPresets.bedrock`                        |
| Mistral           | Chat API                          | `normalizeMistralUsage` / `providerPresets.mistral`                                |
| OpenRouter        | Chat                              | `normalizeOpenRouterUsage` / `providerPresets.openrouter` (provider-reported cost) |
| Vercel            | AI SDK v5/v6                      | `normalizeVercelAiSdkUsage` / `providerPresets.vercelAiSdk`                        |

All normalizers are pure functions over plain objects — no provider SDK peer dependency. Pass the raw response object and get back a `NormalizedUsage`.

`MODEL_PRICES_SEED` covers `openai`, `anthropic`, `gemini`, `mistral`, `deepseek`, `xai` and `groq`.
A price row belongs to one provider id, model id, operation and service tier, and a preset prices from
the provider id its normalizer stamps: `azureOpenai` records `openai` and `vertex` records `gemini`, so
those calls use the seeded rows when the model id matches (`gpt-5-mini`, `gemini-2.5-flash`).
`openaiCompatible(id)` records the `id` you pass, so `'deepseek'` is priced from the seeded rows and
`'together'` needs prices of its own. A model that matches nothing, such as an Azure deployment name,
throws `AI_TOKENS_PRICE_NOT_FOUND` while `pricing.strict` is on (the default): give the context a
`baseModel` or add a price with `upsertPrice`. With `strict` off the record is stored at cost 0 and
marked `priceMissing`.

`bedrock` records provider `bedrock` and `vercelAiSdk` records none (the AI SDK does not say which
vendor served the call), so neither has seeded rows: add a price, and for the AI SDK pass a normalized
usage whose `provider` you set. A hold sized with `{ tokens }` or `{ amountNanoUsd }` takes the
preset's provider, so a `vercelAiSdk` hold is stored as `openai` and billed from the OpenAI rows; name
the provider in a full estimate to avoid that. A Converse response carries no model id: pass
`baseModel` in the context, or `{ model, ...response }`. The `openrouter` preset rates from the cost the
provider reports and needs no price unless a call sets `ratingMode: 'rate-table'`. See
[Pricing & Markup](#-pricing--markup).

---

## 💰 Pricing & Markup

The fundamental difference between "what the provider charged you" and "what you charge your users" is the **markup multiplier**. This library makes that multiplier a first-class configuration option.

```typescript
// Configure at module level:
BymaxAiTokensModule.forRootAsync({
  useFactory: (prisma: PrismaService) => ({
    store: new PrismaAiTokensStore(prisma),
    markup: 4.0, // 4× resale margin
    wallets: { creditRateNanoUsd: 5_000_000_000n } // sell credits at $5 each
  })
})

// Example ledger entry:
// Provider cost: $0.005 (5_000_000n nano-USD)
// Billed to user: $0.020 (20_000_000n nano-USD, after 4× markup)
// Margin: $0.015 per call
```

A provider or model the snapshot does not price needs a rate before it can be rated. Add one with
`PricingService.upsertPrice`; the new row closes the previous one at its `effectiveFrom`, which
defaults to now. Rates are nano-USD per million tokens:

```typescript
await pricing.upsertPrice({
  provider: 'bedrock',
  model: 'my-model', // the model id your calls report
  operation: 'chat',
  inputNanoUsdPerMillion: 3_000_000_000n, // $3 per million input tokens
  outputNanoUsdPerMillion: 15_000_000_000n // $15 per million output tokens
})
```

**Scheduling a price.** `upsertPrice(input, { actor?, reason?, replaceScheduled? })` accepts an `effectiveFrom` that is
now or later:

- Absent, or within 5 s of the clock (the tolerance `WalletService.getBalance` uses for `asOf`), means now. A date further in
  the past is refused with `AI_TOKENS_INVALID_CONFIG` and nothing is written.
- A future date schedules the change: the row in effect at that date ends there, the new row starts there, and `resolveRate`
  answers the old rate until that instant and the new one from it (an interval is half-open: `effectiveFrom <= at < effectiveTo`).
- A second upsert for a tuple that already has a scheduled row is refused (reason `a scheduled price exists`) unless its
  `effectiveFrom` is later than the scheduled row's. With `replaceScheduled: true` it supersedes the scheduled row at the new
  date instead; the superseded row stays in the history, ending where it began, and never answers.
- `reason` (1 to 500 characters) and `actor` reach the `ai_tokens.audit` event of action `ai_tokens.price.upserted`, never the price row.

Every upsert emits an `ai_tokens.audit` event of action `ai_tokens.price.upserted` with the tuple, the new `priceVersionId`, `effectiveFrom`, the row it superseded
(`supersededPriceVersionId`, or `null`), every row it closed or replaced, the rates and the `unitRates` as decimal strings, and `tierThresholdTokens` (`null` when the
price has none). A price event has no
tenant: an empty `tenantId` on an audit event means platform-wide. The route that calls `upsertPrice` changes what every tenant
is billed, so restrict it to platform operators. A later boot with `seedFromSnapshot` leaves scheduled and superseded rows
untouched.

**Known limits of the long-context tier.** A price with `tierThresholdTokens` bills a call above the threshold at the tier
input and output rates, but two figures keep the base input rate, so neither is a charge:

- The cache savings of `UsageReportService` and of the SQL summaries (`cacheReadTokens × (inputRate − cacheReadRate)`) take the
  base input rate, so a record above the threshold shows the savings against the base rate, not the tier one.
- A hold sized with `{ tokens }` estimates its reserve at the base input rate of the model, not the tier rate, so above the
  threshold the reserve is not what the tier rate would charge; a capture settles with the real usage.

One counting rule goes with the tier: `inputTokens` counts only the input the call did not report in a field of its own, so
audio and image input counted in `audioInTokens` or `imageInTokens` must not also be in `inputTokens`, because the threshold
adds them.

For per-tenant or per-feature pricing, implement `IMarkupPolicy`:

```typescript
class MyMarkupPolicy implements IMarkupPolicy {
  resolve(ctx: { feature?: string }): number | Promise<number> {
    return ctx.feature === 'premium.summarize' ? 5.0 : 3.0
  }
}
```

Every billed amount is stored in both `rawCostNanoUsd` (provider cost) and `billedCostNanoUsd` (after markup), so reports can show provider cost, margin, and customer-facing cost independently.

---

## 👛 Wallets & Budgets

### Prepaid Wallets

```typescript
// Grant credits (e.g. on subscription renewal):
await wallets.grant(
  { tenantId, ownerType: 'user', ownerId: userId },
  {
    amountNanoUsd: 25_000_000_000n, // $25 in credits
    expiresAt: nextRenewal,
    idempotencyKey: `allowance:${userId}:${cycle}`,
    reason: 'monthly plan allowance'
  }
)

// Credits are debited automatically when the ledger posts a billed cost.
// Check balance:
const balance = await wallets.getBalance({ tenantId, ownerType: 'user', ownerId: userId })
console.log(balance.nanoUsd) // current balance
```

A grant is spendable from its `effectiveAt` (now, when omitted) until its `expiresAt`, judged on your application's
clock: the service passes the current instant to the store with each debit and reconcile. When `effectiveAt` is
omitted, or is not after your application's clock, the Prisma store keeps the earlier of that instant and the database's, so the grant is in the
balance as soon as it is written (a later `effectiveAt` stays scheduled; an instant that is not after your clock is stored as the earlier of itself and the database's, so one between the database clock and yours reads back as the database's earlier time, and one earlier than both is kept as given). Entries are ordered by the database's creation time, which is the `'fifo'` burn order and breaks ties in the others. Keep NTP running on the application hosts, since their clocks
are the ones that decide and instances that disagree move a grant between them. One that is not
yet due is credited when it falls due, at the next debit or `reconcile()`, through an `adjustment`
entry keyed `activate:<grantId>` (reason `grant activated`); that entry is bookkeeping, so a report of
operator adjustments should skip it. Keys starting `activate:` or `expiry:` are reserved for the store,
and a clash fails with `AI_TOKENS_INVALID_CONFIG`.

> **`getBalance()` can trail the clock.** It reads the stored balance, which changes at a debit or a
> `reconcile()`, so a grant that has just fallen due is not in it until one of them runs. Call `reconcile()`
> when you need the figure that includes every due grant.

#### Refunding to the source, and balances at an instant

`refund()` with no `restore` keeps its old behaviour: it credits the wallet with an entry that no grant owns, so the
credit is spendable at once and never expires. With `restore: 'source'` the refund puts the amount back on the grants
that the debit burned, in proportion to what each still has room for, and links the refund to the debit
(`refundsEntryId`). Pass `debitEntryId` to name the debit, or `usageRecordId` to find it (the wallet must have exactly one debit with that id, or the refund is refused); a `debitEntryId` without
`restore: 'source'` is refused with `AI_TOKENS_INVALID_CONFIG`, since it contradicts the call.

A product sold in whole credits picks the rate (`creditRateNanoUsd`) and never grants or debits a fraction of a credit: every amount is in nano-USD, and credits are only how a balance is shown.

```typescript
const ref = { tenantId, ownerType: 'user', ownerId: userId } as const

await wallets.refund(ref, {
  amountNanoUsd: 90n,
  usageRecordId: 'u-1',
  idempotencyKey: 'refund:u-1',
  reason: 'provider error',
  restore: 'source'
})
```

- The refund writes one `refund` entry and negative allocation rows on the burned grants. No grant is created and no
  posted row is updated, so the ledger stays append-only.
- A part that lands on a grant that has already expired (its `expiresAt` has passed, or the sweep wrote its `expiry:`
  entry) does not come back as spendable credit: the store writes an `expiry:refund:<refundId>:<grantId>` entry that takes
  it out again. A restored credit never outlives the grant it returns to (no rollover).
- What can be restored is the debit, less the refunds already linked to it, less the refunds and positive adjustments
  that carry the same `usageRecordId` and are not linked to any debit. When several debits share one `usageRecordId`, each
  one's cap counts all of that id's unlinked credits, which is conservative: it can refuse a restore that would have fit,
  and never allows one that does not. A later refund that is not linked to a debit is not capped by this rule.
- A debit written by `hold()` or `record()` (key `hold:` or `record:`) is refused for `restore: 'source'`: its grants are
  settled by `capture()`, `release()` and `reverse()`.
- Amounts are `bigint` nano-USD and the split is exact: the parts add up to the refund to the nano-USD. The `credits` figures
  that the service returns are `nanoUsd / creditRateNanoUsd` as a `number` for display and are never stored, so a refund
  that is not a whole number of credits restores a fraction of a credit.
- Entries are listed in the order they committed (`seq`, then `createdAt`, then `id`), and each carries `balanceAfterNanoUsd`,
  the stored balance after it. An entry written before migration 0004 has no `seq` and sorts first when ascending and last when
  descending. A deployment that runs the old and the new code against one wallet orders the rows of the old code by time only.

`getBalance(ref)` is unchanged. `getBalance(ref, { asOf })` answers what could be spent at that instant: a grant not yet
effective, or already expired, is out, and one due but not yet credited is in. `getBalanceBreakdown(ref, { asOf })` lists
the same figure by grant. An `asOf` up to 5 seconds behind the clock is evaluated at now, one further behind is refused
with `AI_TOKENS_INVALID_CONFIG`, and the result carries the instant it used. A store without `balanceAt` and
`balanceBreakdown` is refused with the same code rather than answered from the stored balance.

#### What a debit costs as a wallet grows

A debit reads the wallet's grants and what each has spent, spent grants included, so its cost grows
with the number of grants and their allocations, and the wallet row stays locked while it runs. Grant
fewer, larger credits (one per billing cycle rather than one per event) and watch the debit latency of
your busiest wallets.

### Multi-Dimension Budgets

```typescript
// Set a monthly budget (anchored to subscription renewal, not calendar):
await budgets.upsertBudget({
  tenantId,
  scope: { type: 'user', id: userId },
  features: ['workout.generate'],
  limitCount: plan.maxAIGenerationsPerMonth, // count quota
  limitTokens: plan.aiTokensMonthly, // token quota
  window: 'month',
  anchorAt: subscription.renewalDate, // renewal-anchored window
  softThresholds: [0.8, 1.0],
  policy: 'block'
})

// Check status:
const status = await metering.getStatus(tenantId, { type: 'user', id: userId })
// status.hasAccess and status.blockedBy say whether a budget or the wallet stopped the call;
// status.budgets[].remaining, .usedFraction and .policy describe each budget
```

**Unlimited semantics:** no budget row = unlimited. `limit = 0` = hard block: under policy `block`, `0` refuses every call that spends in that dimension; the other policies only signal. Never use `null` or `0` to mean unlimited.

**Administering budgets is tenant-scoped.** `removeBudget(budgetId, tenantId)`, `rotateWindow(budgetId, tenantId, newWindowStart?)`
and `reconcileWindow(budgetId, tenantId, windowStart)` act only on a budget the tenant owns: for another tenant's id they
answer exactly as they do for an id that does not exist (`removeBudget` does nothing, the other two reject with the same
`AI_TOKENS_INVALID_CONFIG`), and `upsertBudget` refuses an `id` that belongs to another tenant. Because that refusal is a
different answer from creating a new budget, let the library generate budget ids, or use a UUID: an id a caller can guess
tells them whether it exists. Pass the tenant from your verified auth context, never from the request.

**Who manages a budget.** A budget can record the plane that manages it, as an opaque `managedBy` of 1 to 64 characters from
`A-Z a-z 0-9 . _ : -`. `upsertBudget` takes it in the input, and `removeBudget` and `rotateWindow` in their trailing options
(`{ actor?, managedBy? }`); the admin actions take it as `managedBy` beside `actor`. A call that names a manager is refused with
`AI_TOKENS_BUDGET_MANAGED` (HTTP 403) when the budget has another manager; the refusal does not name the other manager, writes
nothing, and emits no audit event. A budget with no manager is not restricted, and a save that names one claims it; a removal or
a rotation never claims. A save that names none keeps the stored manager. The check runs in one transaction on the locked row,
so two planes racing on one budget cannot both win, and an id of another tenant is judged first, so it never reveals another
tenant's manager. A store checks a manager through `replaceManaged`, `removeManaged`
and `rotate` (`PrismaAiTokensStore` has them); a call that names a manager on a store without the method answers
`AI_TOKENS_NOT_SUPPORTED` before it writes. **Trust:** `managedBy` must come from your server code, never from the request body
or query, the same as `actor` and the tenant. **A host that exposes a tenant plane must always pass its manager there:**
omitting it skips the check. The manager does not affect spending: a call is metered against the budget whoever manages it.

**Dates must be valid `Date`s.** `anchorAt` and `expiresAt` of a budget, the `newWindowStart` of `rotateWindow`, the `windowStart` of
`reconcileWindow`, the `occurredAt` of `record`, the `at` of `estimateCost` and `resolveRate`, the `effectiveFrom` of `upsertPrice`, and
the `from` and `to` of a ledger, report or wallet-entry filter are refused with `AI_TOKENS_INVALID_CONFIG`, naming the input and never
the value, when they are an Invalid Date, a string, a number or `null`. `undefined` keeps the default where the input has one. A `Date` from
another realm and a subclass of `Date` are dates, at the JSON boundary of `toJsonSafe`, in the key `deriveIdempotencyKey` derives and in the SQL of the PostgreSQL store as well; a Proxy of a `Date` is not one there, and as an input a Proxy of a `Date` or a subclass whose `getTime` throws is refused. The range is the year 1 to the year 9999, which PostgreSQL 18 round-trips to the millisecond and fails one millisecond outside, and a date outside it is refused with the reason
`<input> must be a date from the year 1 to the year 9999`.

**A name a call does not take is refused.** These calls take a closed list of names and refuse any other with `AI_TOKENS_INVALID_CONFIG`,
before any store call, so that a typo such as `limitt` never reads as a limit that was left out: `PricingService.upsertPrice`,
`LedgerService.query` and `sumCost`, `UsageReportService.summarize` and `export`, `BudgetService.upsertBudget`, and, on `WalletService`,
`getEntries`, `getBalance`, `getBalanceBreakdown`, `grant`, `debit`, `refund` and `adjust`, including the `scope` inside a filter or a budget
and the `beneficiary` inside a filter. The reason names the name that was refused, cut to 64 characters, and leaves it out when it holds a control or format character, a line or paragraph separator or is not well-formed UTF-16. A
price read from a store carries `id` and `effectiveTo`, which `upsertPrice` does not take: leave both out before passing it back. A budget
read from the service carries `createdAt`, the one extra name `upsertBudget` drops without a refusal. `record`, `hold`, `capture`,
`release` and `reverse` read only the names they list and ignore the rest.

---

## 🌊 Streaming

```typescript
const collector = new StreamUsageCollector({
  provider: 'openai',
  model: 'gpt-5-mini',
  preset: providerPresets.openaiChat
})

const hold = await metering.hold(ctx, {
  provider: 'openai',
  model: 'gpt-5-mini',
  operation: 'chat',
  inputTokens: estimatedInput,
  maxOutputTokens: 1024
})

try {
  const stream = await openai.chat.completions.create({
    model: 'gpt-5-mini',
    messages,
    stream: true,
    stream_options: { include_usage: true }
  })
  for await (const chunk of stream) {
    collector.push(chunk) // accumulates chunks, watches for the final usage object
    res.write(chunk.choices[0]?.delta?.content ?? '')
  }
} catch (err) {
  // Aborted or provider error: bill partial usage. capture() is idempotent.
  await metering.capture(hold, ctx, collector)
  throw err
}
await metering.capture(hold, ctx, collector) // settle with provider-final actuals
```

`capture(hold, caller, usage)` and `release(hold, caller, reason)` take the caller, `{ tenantId, scope }` from your verified auth context
(the `ctx` of the hold works). The stored hold must belong to that caller: a hold of another tenant or payer, and a hold that does not
exist, both answer `AI_TOKENS_HOLD_NOT_FOUND`, and the tenant and scope on the `Hold` object are not read. A second argument that is
not a tenant and a scope (the shape of earlier versions) is refused with `AI_TOKENS_INVALID_CONFIG` before anything is read.

A stream cut short has no provider-final usage. When the collector is built with a `tokenizer`, it falls back to a count of the output text; without one, settling it throws `AI_TOKENS_STREAM_USAGE_MISSING`.

---

## 📊 Reporting & Status

```typescript
// Usage summary — by feature, for the last 30 days:
const summary = await reports.summarize({
  tenantId,
  scope: { type: 'user', id: userId },
  from: thirtyDaysAgo,
  to: now,
  groupBy: ['feature', 'model']
})

// Export as CSV (streaming):
const csv = await reports.export({ tenantId, from, to }, 'csv')
csv.pipe(res)

// Access status / remaining budget:
const status = await metering.getStatus(tenantId, { type: 'user', id: userId })
return toJsonSafe(status) // bigint → decimal strings
```

A CSV export writes a text cell that starts with `=`, `+`, `-`, `@`, a tab, a carriage return or a line feed with a leading apostrophe, so a spreadsheet does not run it as a formula, and quotes a cell that holds a carriage return; a negative decimal in an amount or count column is not changed (`-500` stays `-500`) and the NDJSON export is written as it is.

`PrismaAiTokensStore` implements `summarize` as one `SELECT … GROUP BY` over `ai_usage_records`, so a summary reads no ledger row into the process and has no row cap; a store without `summarize` is aggregated in memory, which refuses a filter that matches more than `reporting.maxExportRows` rows. Both paths return the same group keys and totals, and no row when nothing matches. Two things differ on the SQL path: the `reporting.maxExportRows` cap is not applied (a summary covers every match), and a token total above `Number.MAX_SAFE_INTEGER` is refused with `AI_TOKENS_STORE_ERROR`. Cache savings use the price in force at each record's `occurredAt` on both paths, which can differ from the rate a record was charged if a retroactive price is added later; a record with no `priceVersionId` contributes 0. Row order is not guaranteed equal between the two paths (the SQL path orders by the group aliases), so sort the result when order matters.

---

## 📣 Events

When `@nestjs/event-emitter` is installed and `EventEmitterModule.forRoot()` is registered, the library emits typed events on the NestJS event bus:

| Event                                 | When                                                                                                                                                                                                                                                                          |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_tokens.usage.recorded`            | A usage record is posted to the ledger                                                                                                                                                                                                                                        |
| `ai_tokens.usage.reversed`            | A record is reversed by a compensating entry                                                                                                                                                                                                                                  |
| `ai_tokens.hold.released`             | A hold is released without charging                                                                                                                                                                                                                                           |
| `ai_tokens.hold.release_failed`       | A hold could not be released after its handler threw                                                                                                                                                                                                                          |
| `ai_tokens.settle.failed`             | The interceptor or `meter()` left a served call unsettled                                                                                                                                                                                                                     |
| `ai_tokens.budget.threshold_crossed`  | A soft threshold is crossed                                                                                                                                                                                                                                                   |
| `ai_tokens.budget.exceeded`           | A budget is exhausted: `policy` is `block`, `allow` or `throttle`. A `block` is announced by the guard when it refuses the request, or at consume time when the charge is refused. The guard's event names the payer's scope; the consume-time event names the budget's scope |
| `ai_tokens.budget.projected_exceeded` | An estimate would exceed a budget                                                                                                                                                                                                                                             |
| `ai_tokens.wallet.granted`            | Credit is granted to a wallet                                                                                                                                                                                                                                                 |
| `ai_tokens.wallet.low_balance`        | _Reserved._ Declared in the catalog; nothing emits it yet                                                                                                                                                                                                                     |
| `ai_tokens.wallet.depleted`           | A wallet balance reaches zero                                                                                                                                                                                                                                                 |
| `ai_tokens.wallet.insufficient`       | A debit was refused for lack of credit                                                                                                                                                                                                                                        |
| `ai_tokens.price.missing`             | No rate is in effect for a model at the call timestamp                                                                                                                                                                                                                        |
| `ai_tokens.audit`                     | An auditable operation completed. Carries `actor` when the admin call was given one (see below). A price change has the action `ai_tokens.price.upserted` and an empty `tenantId`, meaning platform-wide                                                                      |

All event payloads use `bigint` nano-USD internally and `string` decimal at JSON boundaries.

**Who did it.** The admin-plane calls take an optional `actor` (1 to 256 characters, no control character, no line or paragraph separator, no text-direction control, no lone surrogate): `WalletService.grant` and `adjust` and `BudgetService.upsertBudget` in the input, and `WalletService.reconcile`, `BudgetService.removeBudget` and `rotateWindow`, `MeteringService.reverse`, `LedgerService.verifyChain` and `UsageReportService.export` in a trailing `{ actor }` options argument. The `ai_tokens.audit` event carries it as `actor`; with none given the event has no `actor` key. The actor is trusted input like `scopeResolver`: read it from the host's **verified** auth context, never from the request body or query. It reaches the audit event and nothing else: not a wallet entry, a budget row, the payload hash, a log line or a metric label. A replay of a call with another actor is a replay, not `AI_TOKENS_IDEMPOTENCY_CONFLICT`. An invalid actor is refused with `AI_TOKENS_INVALID_CONFIG` before anything is written, and so is a name in the options that the call does not take (`actorId` for `actor`), and an audit listener that throws never fails the call. `PricingService.upsertPrice` takes the same `actor` in its trailing options. The `reason` of `WalletService.grant` and `adjust` is stored on the wallet entry and shown to the wallet owner wherever entries are listed, so write it for them.

**What the audit events name.** `ai_tokens.audit` carries the details of the operation, never prompt or completion text, and every amount as a decimal string:

| Action                      | Details                                                                                                                                                                                                                                                                                  |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_tokens.wallet.granted`  | `tenantId`, `walletId`, `owner` (`{ type, id }`), `entryId`, `amountNanoUsd`, `expiresAt` (ISO string, or `null` for a grant that does not expire), `reason`                                                                                                                             |
| `ai_tokens.wallet.adjusted` | `tenantId`, `walletId`, `owner`, `entryId`, `amountNanoUsd`, `reason`                                                                                                                                                                                                                    |
| `ai_tokens.budget.upserted` | `tenantId`, `budgetId`, `created` (`true` for a new budget), `scope`, `features` (`null` for all), `limit` (`amountNanoUsd` and `tokens` as strings, `count`, each `null` when not limited), `window`, `anchorAt` and `expiresAt` (ISO string, or `null`), `policy`, `softThresholds`, and `previous` (the same fields as they were) when the save replaced a budget |
| `ai_tokens.budget.removed`  | `tenantId`, `budgetId`, and the same fields the budget had                                                                                                                                                                                                                          |

`created` and `previous` come from the store's `replace`, which reads the row its own write replaced. A custom `IBudgetStore` without `replace` is read before the save instead, so two saves of one id at once can both report the same `previous`, and two concurrent creations of one id can both report `created: true`. The removal event names the budget as it was read just before the removal; a save landing in between makes it show the earlier limits.

**A replay announces nothing.** A `grant`, `adjust` or `debit` repeated under the same idempotency key returns the stored entry and emits no second `ai_tokens.wallet.granted`, `ai_tokens.wallet.depleted` or `ai_tokens.audit`. A custom `IWalletStore` tells the service about a replay by calling the optional `onReplay` of the options of `appendEntry` and `conditionalDebit` once, when it returns the entry an earlier call stored. The option is additive: a store that never calls it keeps the earlier behaviour, in which every write counts as fresh.

The `events.sink` and any sink the observability subpath adds are awaited one after another, each for at most 5 s. A sink that has not settled by then is logged once (`AI_TOKENS_SINK_DELIVERY_TIMED_OUT`, with the event's type and id and no payload) and the call goes on to the next sink and to its caller. The delivery is not cancelled, because `IEventSink.deliver` takes no signal: it keeps running, and a failure of it after the bound is dropped without a line. A sink that settles in time, or fails in time, is handled as before.

When a served call cannot be settled, `MeteringInterceptor` leaves the guard's hold to the reaper, which releases it after
`holds.ttlSeconds`, normally within one `holds.reaperIntervalSeconds`. Until then its reservation goes on counting against the wallet and budget, and a retry with the same
idempotency key gets the same hold. To give the reservation back sooner, call `release()` with a hold whose `id` is the event's
`holdId`, which is the only field of the hold it reads, and a caller of the envelope's `tenantId` and `scope`. `meter()` releases its hold
at once, so that a failed capture strands no headroom for that long. `meter()` and the interceptor
emit `ai_tokens.settle.failed`, whose `where` names the caller, for you to reconcile from your provider's log. When the ledger could
not be read back after the failure, the row may exist all the same: check the ledger before you bill from that log.
`correlationId` is carried when it is text of at most 256 characters with no NUL.

**Known limits of `ai_tokens.settle.failed`.**

- It is a snapshot: the row may post after it. To look it up, query the ledger with the event's `correlationId`: `ledger.query({ tenantId, correlationId, status: ['pending', 'posted', 'released', 'reversed'] })`, or `sumCost` with the same filter. Name the `status` list: `query()` defaults to `posted` and `reversed` rows, so without it a hold that is still `pending` (the interceptor leaves it to the reaper) or was `released` (`meter()` releases it) is not returned. The filter is text of at most 256 characters with no NUL, and `LedgerFilter.correlationId` matches the column exactly, which `PrismaAiTokensStore` does without an index: a tenant with a very large ledger should narrow it with `from`/`to` too. A custom `ILedgerStore` MUST apply `correlationId` in `query` and `sumCost`, otherwise it returns unfiltered rows.
- The error reaches the caller after the event is delivered, and a sink that never settles holds the failed request for 5 s for each event it is waited on: the bound is per sink and per event, so the wait is at most 5 s times the sinks times the events. The interceptor emits one event on a failed settle (`ai_tokens.settle.failed`), and `meter()` with a hold emits two, `ai_tokens.hold.released` from the release it makes and `ai_tokens.settle.failed` (measured 10.0 s with one hung sink). The delivery a bound abandons is not cancelled.
- A small budget or wallet can refuse further calls while an unsettled hold's reservation waits for the reaper; `release()` it as above.

---

## 🚨 Error Codes

All errors are `AiTokensException extends HttpException`. Use the exported `AI_TOKENS_ERROR_CODES` catalog in switch/catch:

| Code                             | HTTP | When                                                                                                |
| -------------------------------- | ---- | --------------------------------------------------------------------------------------------------- |
| `AI_TOKENS_NOT_CONFIGURED`       | 503  | Reserved; nothing raises it                                                                         |
| `AI_TOKENS_INVALID_CONFIG`       | 500  | Bad markup, negative limits, a date that is not a valid `Date`, missing `scopeResolver`, missing fx |
| `AI_TOKENS_UNKNOWN_PROVIDER`     | 400  | No preset/normalizer and usage is not already `NormalizedUsage`                                     |
| `AI_TOKENS_USAGE_MALFORMED`      | 422  | Normalizer could not read required token fields                                                     |
| `AI_TOKENS_PRICE_NOT_FOUND`      | 422  | No effective-dated rate after the model-resolution chain (strict mode)                              |
| `AI_TOKENS_FX_REQUIRED`          | 500  | `currency !== 'USD'` with no `fx` resolver                                                          |
| `AI_TOKENS_BUDGET_EXCEEDED`      | 402  | A hard spend budget blocks the call                                                                 |
| `AI_TOKENS_QUOTA_EXCEEDED`       | 429  | A hard token/count quota blocks the call                                                            |
| `AI_TOKENS_INSUFFICIENT_CREDITS` | 402  | Wallet debit failed (balance + overdraft below amount)                                              |
| `AI_TOKENS_HOLD_NOT_FOUND`       | 404  | `capture()`/`release()` on an unknown hold or one of another caller                                 |
| `AI_TOKENS_HOLD_EXPIRED`         | 410  | `capture()` after the reaper swept the hold (retry via `record()`)                                  |
| `AI_TOKENS_HOLD_ALREADY_SETTLED` | 409  | `capture()` after `release()`                                                                       |
| `AI_TOKENS_IDEMPOTENCY_CONFLICT` | 409  | Same idempotency key, different request; or reversing an already-reversed or a compensating record  |
| `AI_TOKENS_STREAM_USAGE_MISSING` | 422  | Stream ended without provider usage and no tokenizer fallback available                             |
| `AI_TOKENS_STORE_ERROR`          | 500  | Persistence adapter raised an error that retrying does not fix                                      |
| `AI_TOKENS_STORE_UNAVAILABLE`    | 503  | Persistence adapter cannot serve the call now; retry it (no `Retry-After` is set)                   |
| `AI_TOKENS_INVALID_QUERY`        | 400  | A query argument of an admin read is malformed                                                      |
| `AI_TOKENS_LIMIT_EXCEEDED`       | 400  | A page size or range of an admin read above the configured limit; answered 400, not a quota         |
| `AI_TOKENS_NOT_SUPPORTED`        | 501  | The configured store cannot serve an admin read                                                     |
| `AI_TOKENS_FEATURE_DISABLED`     | 409  | An admin read needs a feature the module has switched off                                           |
| `AI_TOKENS_EXPORT_BUSY`          | 503  | An admin instance already holds `maxConcurrentExports` exports; retry the export                    |
| `AI_TOKENS_BUDGET_MANAGED`       | 403  | The budget is managed by another manager; nothing was changed                                       |

### Set a connect timeout on the database client

`AI_TOKENS_STORE_UNAVAILABLE` is raised only when the driver reports a failure; it also covers a failure of the connection, not of the call, that Prisma 7's `pg` adapter
reports as `P2010` with the cause kind `DatabaseNotReachable`, `ConnectionClosed`, `TooManyConnections`, `SocketTimeout` or
`TransactionWriteConflict`. A database that is paused or whose
network drops without closing the socket makes some drivers wait forever instead, and the library cannot classify a
call that never fails. With Prisma 7's `pg` adapter the pool gives up connecting after its `connectionTimeoutMillis`.
Set the bounds on the client you pass to the store: `connectionTimeoutMillis` plus a `statement_timeout` on the
`pg` pool.
A `statement_timeout` is the one bound that stops a statement in the database: it ends a statement that runs too long with
the error `57014`, which the store answers as `AI_TOKENS_STORE_UNAVAILABLE`. It applies to every statement of that client, writes
included, so choose it for the slowest write the client makes, not only for a read.

### Log events

Every operational line the library writes is one object through the Nest `Logger`, not a string: `event` is a closed `AI_TOKENS_*`
code, `message` is fixed library text, and every other key is a closed value or a number. The message and the fields never carry the text of a host's error, a prompt, an amount or a key's value. A line that
used to carry a dotted tag (`ai_tokens.hold_reaper.tick_stalled`) keeps it at the front of `message`, so a search on it still matches.

| Event                                       | Level | Fields                                           | When                                                                                                                                                                                          |
| ------------------------------------------- | ----- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AI_TOKENS_REDIS_COUNTER_CLIENT_ERROR`      | warn  | `code` (when the failure has one)                | An error event of a Redis client the counter store created                                                                                                                                    |
| `AI_TOKENS_ORPHAN_CLAIM_LATE_APPEND`        | warn  | `claimId`                                        | A ledger append met the claim row the orphan sweep left under its key                                                                                                                         |
| `AI_TOKENS_TELEMETRY_SINK_FAILED`           | warn  | `error`                                          | A telemetry sink threw or rejected                                                                                                                                                            |
| `AI_TOKENS_HOLD_RELEASE_FAILED`             | warn  | `holdId`, or `error` when the line itself failed | The interceptor could not release a hold after a handler error; the reaper reclaims it                                                                                                        |
| `AI_TOKENS_REAPER_SCAN_FAILED`              | warn  | `error`                                          | The scan of expired holds or of rows owing effects failed; the tick ends                                                                                                                      |
| `AI_TOKENS_REAPER_SETTLEMENT_FAILED`        | warn  | `count`, `first`                                 | Rows the settlement sweep could not finish in a tick                                                                                                                                          |
| `AI_TOKENS_REAPER_ORPHAN_INACTIVE`          | warn  | none                                             | Once at boot: the wallet store cannot list debits across wallets                                                                                                                              |
| `AI_TOKENS_REAPER_TICK_SKIPPED`             | warn  | none                                             | Once per run of ticks that found the previous sweep still running                                                                                                                             |
| `AI_TOKENS_REAPER_TICK_STALLED`             | warn  | `seconds`                                        | A sweep ran too long and was abandoned                                                                                                                                                        |
| `AI_TOKENS_REAPER_SWEEP_BLOCKED`            | warn  | none                                             | Once per run of ticks while two sweeps are still running                                                                                                                                      |
| `AI_TOKENS_REAPER_SWEEP_FAILED`             | warn  | `error`                                          | A timer-driven sweep rejected                                                                                                                                                                 |
| `AI_TOKENS_REAPER_HOLD_FAILED`              | warn  | `holdId`                                         | One expired hold could not be reaped                                                                                                                                                          |
| `AI_TOKENS_BUDGET_SWEEP_SCAN_FAILED`        | warn  | `error`                                          | The listing of stale budget references failed                                                                                                                                                 |
| `AI_TOKENS_BUDGET_SWEEP_PRUNE_SKIPPED`      | warn  | `tenants` (when per tenant)                      | Given-back pruning is paused because an owed marker is older than the retention                                                                                                               |
| `AI_TOKENS_BUDGET_SWEEP_SETTLE_FAILED`      | warn  | `count`                                          | References a tick could not settle                                                                                                                                                            |
| `AI_TOKENS_ORPHAN_SWEEP_SCAN_FAILED`        | warn  | `error`                                          | The listing of wallet debits failed                                                                                                                                                           |
| `AI_TOKENS_ORPHAN_SWEEP_SETTLE_FAILED`      | warn  | `count`                                          | Debits a tick could not settle                                                                                                                                                                |
| `AI_TOKENS_SETTLE_FAILED`                   | warn  | `where`, `holdId` (when present), `error`        | A served call was not settled, or its settle-failed event was not delivered                                                                                                                   |
| `AI_TOKENS_ON_THROTTLE_FAILED`              | warn  | `error`                                          | The `onThrottle` callback threw or rejected                                                                                                                                                   |
| `AI_TOKENS_EMITTER_LISTENER_FAILED`         | error | `eventType`, `eventId`                           | An event-emitter listener threw                                                                                                                                                               |
| `AI_TOKENS_SINK_DELIVERY_FAILED`            | error | `eventType`, `eventId`                           | The event sink failed to deliver                                                                                                                                                              |
| `AI_TOKENS_SINK_DELIVERY_TIMED_OUT`         | warn  | `eventType`, `eventId`                           | An event sink had not settled after 5 s; it was left running and the call went on                                                                                                             |
| `AI_TOKENS_ROLLBACK_HOLD_REFUND_FAILED`     | warn  | none                                             | The wallet refund of a hold rollback failed                                                                                                                                                   |
| `AI_TOKENS_ROLLBACK_BUDGET_RELEASE_FAILED`  | warn  | none                                             | The budget release of a hold rollback failed                                                                                                                                                  |
| `AI_TOKENS_REVERSAL_REFUND_FAILED`          | warn  | none                                             | The wallet refund of a reversal failed                                                                                                                                                        |
| `AI_TOKENS_REVERSAL_BUDGET_RELEASE_FAILED`  | warn  | none                                             | The budget release of a reversal failed                                                                                                                                                       |
| `AI_TOKENS_WITHDRAW_REFUND_FAILED`          | warn  | none                                             | The wallet refund of a withdrawn enforcement failed                                                                                                                                           |
| `AI_TOKENS_WITHDRAW_BUDGET_RELEASE_FAILED`  | warn  | none                                             | The budget release of a withdrawn enforcement failed                                                                                                                                          |
| `AI_TOKENS_OWED_CLEAR_FAILED`               | warn  | `recordId`                                       | The effects-owed marker of a row could not be cleared                                                                                                                                         |
| `AI_TOKENS_REVERSAL_LEG_FAILED`             | warn  | `recordId`                                       | A leg of a reversal failed; the settlement sweep finishes it                                                                                                                                  |
| `AI_TOKENS_BUDGET_COUNTER_RESET_FAILED`     | warn  | `budgetId`                                       | A counter reset on rotation failed                                                                                                                                                            |
| `AI_TOKENS_ADMIN_BUDGET_STATUS_UNAVAILABLE` | warn  | `budgetId`                                       | An admin budget action committed, but the status of its window could not be read; the action's answer carries `status: null`                                                                  |
| `AI_TOKENS_BUDGET_STORE_UNAVAILABLE`        | warn  | `budgetId`                                       | The budget store is unavailable and the call is allowed (`failClosed` off)                                                                                                                    |
| `AI_TOKENS_THROTTLE_NO_CALLBACK`            | warn  | `budgetId`                                       | A budget with policy `throttle` was exceeded and no `onThrottle` is set                                                                                                                       |
| `AI_TOKENS_BUDGET_COUNTER_ADJUST_FAILED`    | warn  | `counterKey`                                     | A counter could not be adjusted                                                                                                                                                               |
| `AI_TOKENS_BUDGET_COUNTER_OVERFLOW`         | warn  | `counterKey`                                     | A counter overflowed its ceiling (2^53 − 1) and was resynced from the database. The official Redis store throws on a value above it and logs `AI_TOKENS_BUDGET_COUNTER_ADJUST_FAILED` instead |
| `AI_TOKENS_BUDGET_COUNTER_FALLBACK`         | warn  | `budgetId`                                       | A counter is unavailable; the database answers                                                                                                                                                |
| `AI_TOKENS_BUDGET_COUNTER_ROLLBACK_FAILED`  | warn  | `counterKey`                                     | A counter rollback failed                                                                                                                                                                     |
| `AI_TOKENS_CONTENT_SIDECAR_FAILED`          | error | `recordId`                                       | A content sidecar could not be written                                                                                                                                                        |
| `AI_TOKENS_RELEASE_CAPTURED_HOLD`           | warn  | `holdId`                                         | `release()` was called on an already-captured hold and ignored                                                                                                                                |

### Logging the cause of a store error

An `AiTokensException` body is what a client receives: the code, a fixed message and a few safe
details. The error that actually failed (a driver error, a refused connection) is the exception's
standard `cause`, never part of the body, and Nest's default exception filter does not log an
`HttpException`. Log `exception.cause` yourself from an exception filter for statuses of 500 and above,
and keep it out of the response: it can name the host, a statement or a row.

The `reason` of a refused option or input names what was refused and the bound it broke, and never repeats the value, so a string
read from an environment variable cannot reach a response body or a log through it. Match on the option name in the reason, not on
the value. The public methods that take them also refuse an argument of the wrong kind with `AI_TOKENS_INVALID_CONFIG`, naming the argument and never
repeating the value, where it used to fail with a raw `TypeError`, `RangeError` or `SyntaxError` that did: an identifier (tenant, key, model,
provider, operation, scope, wallet owner) that is not a string, a token count, `limit` or `offset` that is not a whole number of 0 or more, a hold
estimate, a cost estimate or a metering context that is not an object, and a `groupBy` that is not an array of the documented dimensions. A runtime error may carry, in its `details`, an identifier the caller already holds (`holdId`, `idempotencyKey`,
`budgetId`, `tenantId`, `provider`, `model`, `operation`, `serviceTier`, `recordId`) so the caller can correlate it, but only when the value is a string of at most 256
characters; otherwise the field is left out. The budget errors also carry the `dimension` that refused (`cost`, `tokens` or `count`). A refusal at startup never carries a supplied value: `AI_TOKENS_FX_REQUIRED` has no
`details`.

---

## 🔭 Observability

The `./observability` subpath adds Prometheus metrics, a readiness indicator and OpenTelemetry spans. It needs `@bymax-one/nest-core ^1.8.0` and `@prometheus-io/client ^0.16.1`; both are required by this subpath, which imports them, and optional for the package as a whole. `@opentelemetry/api ^1.10` is an optional peer: without it no span is opened. The main entry imports none of them.

```ts
import { Module } from '@nestjs/common'
import { BymaxAiTokensModule } from '@bymax-one/nest-ai-tokens'
import { PrismaAiTokensStore } from '@bymax-one/nest-ai-tokens/prisma'
import { AiTokensObservabilityModule } from '@bymax-one/nest-ai-tokens/observability'

@Module({
  imports: [
    BymaxAiTokensModule.forRootAsync({
      useFactory: (prisma: PrismaService) => ({ store: new PrismaAiTokensStore(prisma) })
    }),
    AiTokensObservabilityModule
  ]
})
export class AppModule {}
```

The metrics are counted from the library's own typed events, through a sink added next to any `eventSink` you configured; it never replaces yours. A failure while recording a metric is logged by its code and never reaches `record`, `hold` or `capture`.

### Metrics

| Name                                   | Type    | Labels    | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------- | ------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bymax_ai_tokens_consumptions_total`   | counter | `outcome` | Metered consumptions. `outcome` is `ok` (a usage was recorded), `blocked` (a budget with policy `block` refused the call, at the guard or while it was being consumed), `throttled` (a budget with policy `throttle` was exceeded; it is also counted `ok` when the call is served and its usage recorded, and `insufficient_funds` or `blocked` when the call is then refused), `insufficient_funds` (a wallet debit was refused for lack of credit; a refusal after the call was served is also counted `error`) or `error` (the call was served but its settlement failed). A usage already counted is not counted again while its id is remembered |
| `bymax_ai_tokens_spend_nano_usd_total` | counter | none      | Billed cost of the recorded usages, in nano-USD. A system cost (`isSystemCost`) is observed but not added, as it consumes nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `bymax_ai_tokens_holds_reaped_total`   | counter | none      | Holds the reaper released after they expired                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `bymax_ai_tokens_holds_active`         | gauge   | none      | Holds that are pending now. Registered only when the store implements `countActiveHolds()`; one read at a time, bounded by a deadline, and its outcome answers the scrapes of a short window. A count that is not a finite non-negative number is refused. On a failure or a refusal the scrape carries no sample and the failure is logged. While a count is still running past its deadline, the scrape carries no sample and logs nothing                                                                                                                                                                                                           |

Precision: the spend counter is a float64, so it is exact up to 2^53 nano-USD, about 9 million USD per process lifetime. It is not clamped. The ledger, not this counter, is the record of money.

The label values come from a closed set and carry no tenant, user, feature or id.

A store call that never settles keeps the `bymax_ai_tokens_holds_active` series absent for the life of the process, after a single warning. Alert on that series being absent: an absent series is the only signal of a count that is stuck.

### Health

`AiTokensHealthIndicator` is named `ai_tokens`. It calls the store's optional `ping()` with a 3 s bound, below the core indicator timeout, and reports `up` or `down` with no error text. One ping is in flight at a time: while the store has not answered the earlier one, a check waits on it and reports `down` at its own bound, so a stalled database is not given a new query per probe. The query that stalled is not cancelled. A ping still unanswered after 12 s is given up on: the next check sends one replacement, so a ping that never settles cannot hold the indicator `down` until restart. A store that stays hung is given at most one replacement query per 12 s, sent by the next check, and each may hold a pool connection until the driver times out. A check whose signal is already aborted sends nothing. A store with no `ping()` reports `up` with the detail `ping: not supported by the store`. The indicator covers the ledger store only: the reachability of the Redis budget counter is not part of it, so cover that with your own Redis health check.

### Spans

When `@opentelemetry/api` is installed, one span is opened per operation: `ai_tokens.consume` (an enforcing `record`), `ai_tokens.hold` and `ai_tokens.settle` (`capture`). The attributes are `bymax.ai_tokens.operation` and, on failure, `bymax.ai_tokens.error_code`; a failure also sets the status to ERROR with the library error code. No tenant, user, amount or text is attached.

### Observability log events

| Event                                   | Level | When                                                                                 |
| --------------------------------------- | ----- | ------------------------------------------------------------------------------------ |
| `AI_TOKENS_OBS_HOLDS_GAUGE_UNSUPPORTED` | warn  | Once at boot: the store has no `countActiveHolds()`, so no holds gauge is registered |
| `AI_TOKENS_OBS_HOLDS_COUNT_FAILED`      | warn  | Counting the active holds failed or ran out of time; the scrape carries no sample    |
| `AI_TOKENS_OBS_METRIC_RECORD_FAILED`    | warn  | A metric could not be recorded from an event                                         |

---

## 🔢 BigInt & JSON

`bigint` does not survive `JSON.stringify`. Use `toJsonSafe()` at controller boundaries:

```typescript
import { toJsonSafe } from '@bymax-one/nest-ai-tokens'

// In your controller:
return toJsonSafe(await metering.getStatus(tenantId, scope))
// bigint fields (wallet.balanceNanoUsd, budgets[].spent.nanoUsd, etc.) become decimal strings.

// For display/formatting:
import { formatNanoUsd } from '@bymax-one/nest-ai-tokens/shared'
formatNanoUsd(5_000_000n) // '$0.005000'
formatNanoUsd(5_000_000n, { currency: 'BRL', fxRateNano: 5_000_000_000n }) // '0.025000 BRL'
```

---

## 🏗️ Architecture

```
                        HTTP request
                             │
                             ▼
                   ┌─────────────────────┐
                   │     BudgetGuard     │  ← scopeResolver
                   │  check-only; holds  │    (your VERIFIED auth
                   │  when an estimate   │     context, never the
                   │  is declared        │     client's body)
                   └──────────┬──────────┘
                              │  refuses here if a hard budget is spent
                              ▼
                        your handler
                     (calls the provider)
                              │
                              ▼
                   ┌─────────────────────┐
                   │ MeteringInterceptor │
                   │ extracts usage, then│
                   │ settles the hold or │
                   │ records post-hoc    │
                   └──────────┬──────────┘
                              │
                              ▼
                        normalizers/
              9 providers → one usage shape
                              │
                              ▼
                          pricing/
            rate in effect AT the call timestamp
                    (never re-rated)
                              │
                              ▼
                          markup/
              multiplier or IMarkupPolicy
                              │
                              ▼
                          ledger/
             append-only; a correction is a
             compensating record. Optional hash
             chain over the previous posted entry
                              │
              ┌───────────────┴───────────────┐
              │                               │
        wallets/budgets            RedisBudgetCounterStore
      append-only entries          one Lua incrIfBelow —
      spend · tokens · count       check and increment
      per scope per window         cannot interleave
```

**Storage is an adapter, not a dependency.** `./prisma` is the reference
implementation over PostgreSQL and `./redis` accelerates budget counters; both are
peers you already control. The library defines the contracts.

---

## 🔐 Security Model

This library decides what a customer is charged and holds the record that proves it. Money,
append-only corrections and the database-enforced idempotency key are described above; what is
specific to security is below.

- **The hash chain is tamper-_evident_, not tamper-_proof_.** It makes an edited row detectable by
  anyone who verifies it; it does not stop someone with write access from rewriting the chain
  wholesale. Pair it with database permissions that limit who can write the ledger table.
- **Prompt and completion text never reach the ledger, the events or the telemetry.** The stream
  collector holds response text only to count it, and the telemetry carries model, operation,
  provider and service tier. The one opt-in exception is `IContentStore`, a sidecar that stores
  text, passed through your `content.mask` (identity by default), under a TTL, apart from the ledger, with a `purge()` by tenant, record or
  subject. It is off unless you provide a store, and you bring its schema and retention job: the
  library ships no implementation.
- **Budget checks are atomic.** The Redis counter runs check-and-increment as one Lua script, so two
  concurrent requests cannot both fit under a cap that holds one.
- **Who closes the Redis client.** The library closes what it creates and the host closes what it passes in.
  A `RedisBudgetCounterStore` built from a connection URL opens its own client and quits it when the Nest
  application closes (a graceful `quit()` bounded by `closeTimeoutMs`, default 2000 ms, then `disconnect()`),
  so the process can exit. A client you pass in is never touched; close it yourself, and call `disconnect()`
  only while its `status` is not `'end'`: `ioredis` arms a 2000 ms teardown timer on `disconnect()` that only
  a `'close'` event clears, and a client that has already ended never emits one, which keeps the process
  alive about two seconds longer.
- **A failed counter command rejects with the store's own error.** Its message is `counter command failed` and its `code`, when
  the failure has one, is the code of the Redis reply or of the client (`OOM`, `READONLY`); the error of the
  client is not passed on. A connection URL that cannot be parsed rejects with `invalid connection URL`. An error event of a client
  the store created from a URL is logged as `AI_TOKENS_REDIS_COUNTER_CLIENT_ERROR` with at most its `code`; on a client you pass
  in, listen for `error` yourself.
- **A stopped Redis costs one timeout, then the database answers.** The client a `RedisBudgetCounterStore` creates from a URL
  retries a command once and fails it after `commandTimeoutMs` (default 500 ms, a whole number from 1 to 2,147,483,647). Measured
  against a stopped Redis 7, a command failed in about 500 ms (327 to 503 ms), where the `ioredis` defaults held it for 73 and 107 s; the
  store was serving again 0.3 to 2.5 s after the server came back, which the reconnect backoff of `ioredis` sets. The budget service treats the failure as an unavailable counter
  and decides from the database window, so a call is still counted and refused at the limit. The offline queue stays on, so a
  command issued while the connection is still opening waits for it instead of failing. A client you pass in keeps your own
  settings: set `maxRetriesPerRequest`, `commandTimeout` and `enableOfflineQueue` on it yourself.
- **The hold reaper does not pile up sweeps.** A tick that finds the previous sweep still running does nothing, and a run of
  skipped ticks is one `AI_TOKENS_REAPER_TICK_SKIPPED` line, so a slow store is not swept twice at once. A sweep that runs
  too long is abandoned with one `AI_TOKENS_REAPER_TICK_STALLED`
  line and the next tick starts a fresh sweep, so a scan that never settles does not stop the reaper for good; the abandoned
  sweep's late end does not mark the fresh sweep as finished. An abandoned sweep keeps its store connection until
  the store gives it up, so while it is still running a second stall starts no third sweep, with one
  `AI_TOKENS_REAPER_SWEEP_BLOCKED` line per run of such ticks, and the reaper sweeps again when either settles. The timer never stops.
  A hold that fails to be released is tried once per sweep, with one warning: the sweep names it to the store (`findExpiredHolds`'s optional third argument, which `PrismaAiTokensStore` applies in SQL), so the healthy holds behind it are still reached. After three consecutive batches in which no hold could be moved the sweep stops and hands the ids that failed (at most 10 000) to the next sweep, which leaves them out so the healthy holds behind them are reached; the first sweep that reaches the end of the scan, or that finds more than 10 000 carried ids, forgets them, so a failing hold is retried then. A restart also forgets them. A custom store that ignores the argument is still correct: the reaper drops the failed holds it is given again, and the sweep ends without reaching the holds they hide.
- **The scope resolver is trusted input.** `scopeResolver` decides whose budget and wallet a request
  draws on, so it must read the host's **verified** auth context, never the body or query: a resolver
  that reads a tenant id from request input lets a caller bill someone else.
- **Supply chain.** `dependencies` is `{}`, third-party Actions are pinned by commit SHA (org-internal
  reusables by tag).
- **An argument is read once, at the call.** Every object a host passes to a public method is read by the names of its type, once, and
  the call works on that copy, so a getter or a Proxy trap that answers differently the second time cannot change what is checked and
  what is used. A field a Proxy answers by its `get` trap is read like any other. What cannot be read (a getter or a trap that throws) is
  refused as `AI_TOKENS_INVALID_CONFIG`, naming the field and never the host's own error. The maps the library lists itself
  (`context.extraUnits`, `tags`, a price's `unitRates`, the keys of a record) are copied with limits on depth, length and total size; a value that contains itself, and a Proxy that
  lists no key (which answers for names nobody can list, so an empty copy would drop what it holds), are refused, and a `Buffer` or
  a typed array is kept as it is. The raw response of a provider is not copied: the normalizer reads it by the names of its provider,
  through a view that answers each field the same way every time, and a Proxy in it that lists no key, where a normalizer lists keys, is refused as
  `AI_TOKENS_USAGE_MALFORMED`. A usage that is already normalized is read by the names of `NormalizedUsage`. A `StreamUsageCollector`
  passed to `capture()` is used as it is, and a repeated `capture()` of a settled hold returns its record without reading the usage.
  A normalizer of the host receives the host's own object (it may call a method of it or rely on its class), and a function that wraps
  a built-in normalizer is a normalizer of the host: it gets no view.
- **The counts of a usage are counts.** Every built-in normalizer reads a count that is there as a whole number from 0 to the largest safe
  integer, and a value that is not one (a string, `NaN`, `Infinity`, a negative, a fraction, a list) is refused as `AI_TOKENS_USAGE_MALFORMED`
  where it used to be read as `0`, billing the call for less than it used, or as a negative, for more. A part of a total that is more than
  its total (cached, audio or reasoning tokens past the prompt or the completion) is refused, a container of counts that is there must be an
  object, and a count that is absent, or `null`, is `0`.
- **Tool units are counts, billed the same on `record()` and on `capture()`, and the host's count wins.** The tool units of a call are
  the ones the provider reported in the usage and the ones the host puts on the context as `extraUnits`, merged. For a unit both name, the
  host's count replaces the provider's, because the host is the billing caller: a host that passes `{ web_search_requests: 0 }` bills 0
  for that unit whatever the provider reported. A hold stores its `extraUnits`, and `capture()` bills them with the units of the usage.
  A unit count that is not a whole number from 0 to the largest safe integer (a negative, a fraction, `NaN`, `Infinity`, a string, `2**53`)
  is refused as `AI_TOKENS_USAGE_MALFORMED` before anything is debited. When rated from prices, a unit above 0 with no `unitRates` rate
  is a missing price: refused as `AI_TOKENS_PRICE_NOT_FOUND` when `pricing.strict` is on, and otherwise billed for
  what has a price, with `priceMissing` set on the record and `ai_tokens.price.missing` raised.
  The seeded snapshot lists a `web_search_requests` rate only for the models that carry one in `src/prices/model-prices.seed.ts`;
  for the others a call with web searches is refused under `pricing.strict` until the host lists a rate with `upsertPrice`. `-0` is 0, not a negative count. A capture's units can
  push the settled amount past the hold, whose reservation covers the token estimate and not the units: a host with a strict credit
  policy sizes the estimate with them.
- **What else a usage must satisfy.** The tokens of one call may not add up to more than 2,147,483,647, the most a ledger row stores: a
  larger call is refused as `AI_TOKENS_USAGE_MALFORMED` before anything is debited. A count a response reports twice (the AI SDK's
  reasoning tokens and cache reads, at the root of the usage and in its details; the cache hit of an OpenAI-compatible gateway, at the
  root and nested) is one count: two equal values are billed once and two that differ are refused as `AI_TOKENS_USAGE_MALFORMED`, and
  `0` beside a non-zero value differs, so a gateway that zero-fills one of the two is refused on every call that cached. A cache write
  named by a total and by a split (Anthropic `cache_creation_input_tokens` and `cache_creation`, Bedrock `cacheWriteInputTokens` and
  `cacheDetails`) is billed by the total when the split reports nothing, and a total that disagrees with a non-empty split, or a null
  entry of `cacheDetails`, is refused. OpenAI chat and Responses audio output tokens are part of the completion tokens and are billed
  once, at the audio rate. A negative count, a count past the largest safe integer and a negative provider-reported cost in a usage a
  host normalized itself are refused, never clamped. A hold estimate above that bound is refused as `AI_TOKENS_INVALID_CONFIG` before
  anything is reserved.
- **A process whose prototypes are not the engine's is refused.** The module does not start, and no call that moves, reads or reports money
  runs, while this
  realm's `Object.prototype` holds a name the engine does not define, lacks one it defines, or holds one changed (its enumerability, or a function
  that is not the engine's), or while any function of the standard namespaces and constructors the library relies on (`Object`, `Reflect`, `Array`, `Math`, `Number`, `String`,
  `Set`, `Map`, `Date`, `BigInt`, `DataView`, `TextEncoder`, typed arrays and the others, with their prototypes) is no longer the function it
  met when it loaded, or the name of one of them is rebound to another object. `Promise`, its prototype and its binding are exempt, with one exception: tracing and
  monitoring agents (`dd-trace`, New Relic, `zone.js`) wrap them after load on healthy hosts, but `Promise.prototype.constructor` must stay the engine's `Promise`, the getter of `Promise[Symbol.species]` must stay the engine's, and
  neither it nor `Promise.prototype.then` may be an accessor, because a native `await` reads `constructor` and, when it is not `Promise`, calls `then`. The code that
  settles a store result or serializes the writes of a call uses `await`, which does not look the global `Promise` up. `JSON` is exempt too, because a host's own tests spy on it: the keys, the statement parameters and the hashes are made with the `JSON.stringify` the library met when it loaded. The refusal is `AI_TOKENS_INVALID_CONFIG`, nothing is written, and it says how many names of `Object.prototype`
  differ and how many built-ins do, with a count, never a name or a value. A host that extends `Object.prototype` (a
  `should`-style assertion library, a polyfill) cannot run the library, and neither can a process that patches one of those built-ins in place
  (`jest.spyOn(Date, 'now')` in a host's own tests): restore the built-in before the call. The global `Date`
  is one of them, so a fake clock (`jest.useFakeTimers()`) must be restored before the library is called. A symbol on `Object.prototype` is
  counted whether it is enumerable or not, except the one hidden mark that Jest puts there. Beneath the check, the library still reads every option, decorator
  field, usage, filter, row and descriptor as the host's own, so a name planted between the check and the read is not taken for a value the
  host set.
- **The records a service returns are copies, and a store is read through a copy.** Every argument a service hands a store, and every row
  the store hands back, is copied (a plain object or an instance of a class, by its own fields and the getters of its class, into an object
  with no prototype; a `Date`, a `Map`, a typed array and the other built-ins are handed on as they are). A `UsageRecord`, a `Budget`, a wallet
  entry or a price version a service returns therefore has no `hasOwnProperty` or `toString` (`String(record)` throws; use
  `Object.hasOwn(record, name)` and `JSON.stringify`, which are unchanged) and is not an `instanceof` anything. A record or list nested
  deeper than 8 levels in a store argument or row is refused as `AI_TOKENS_INVALID_CONFIG`. A frozen or sealed store object is accepted. A
  usage a built-in normalizer returns has no prototype either.

---

## 🛡️ Security Table

| Control          | Implementation                                                                        |
| ---------------- | ------------------------------------------------------------------------------------- |
| Money            | `bigint` nano-USD on every persisted amount; no float arithmetic on a money path      |
| Ledger           | Append-only; a correction is a compensating record                                    |
| Tamper evidence  | Optional per-entry hash chain, checked by `verifyChain`; evident, not proof           |
| Double charging  | Unique constraint on the idempotency key; the violation is the exactly-once signal    |
| Rating           | Priced at the call timestamp and never re-rated                                       |
| Content          | Never in the ledger, events or telemetry; opt-in `IContentStore` sidecar, your schema |
| Budget races     | One atomic Lua check-and-increment in the Redis counter                               |
| Caller identity  | `scopeResolver` reads the verified auth context, never the request body or query      |
| Provider surface | Normalizers read plain objects; no provider SDK dependency, no outbound call          |
| Supply chain     | `dependencies` is `{}`; third-party Actions pinned by commit SHA                      |

---

## 🧱 Tech Stack

- **Runtime:** Node.js 26+
- **Framework:** NestJS 12 (guard + interceptor, `Symbol()` tokens)
- **Persistence:** `@prisma/client ^7` (peer) over PostgreSQL.
  CI typechecks and unit-tests the declared floor, `@prisma/client` 7.0.0. Known limits: the e2e suite does not run
  at the floor, only on the locked 7.x; and 7.0.0 names Node.js 24 as its newest line in `engines`, so take a
  current 7.x on Node.js 26
- **Budget acceleration:** `ioredis ^6` (peer), optional; the Redis server must be 6.0 or later, because the counter script floors a value with `SET ... KEEPTTL`
- **Events:** `@nestjs/event-emitter ^12` (peer), optional
- **Telemetry:** optional `ITelemetrySink` port; the main entry imports nothing from `@opentelemetry/api` (only `./observability` does, as an optional peer)
- **Observability:** `./observability` — `@bymax-one/nest-core ^1.8.0` and `@prometheus-io/client ^0.16.1` (needed by that subpath), `@opentelemetry/api ^1.10` (optional)
- **Build:** tsup — ES modules only, with `.d.ts` declarations; `require()` loads them through Node's `require(esm)`
- **Tests:** Jest + Testcontainers (PostgreSQL, end-to-end) + Stryker (mutation)
- **TypeScript:** type-checked by 7, strict (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), zero `any`

---

## 🧪 Testing & Quality

This library decides what a customer is charged, so the suite is held to a bar beyond "the
tests pass".

- ✅ **100% coverage and a 100% mutation score** ([Stryker](https://stryker-mutator.io/), `break: 100`;
  [report](./docs/mutation_testing_results.md)), both enforced as gates
- ✅ **New behaviour ships with tests** — CI runs the coverage gate on every pull request and the mutation
  gate on `main` after a merge
- ✅ **Real PostgreSQL in e2e** — Testcontainers, so the unique constraint that prevents a double charge
  runs against an actual database
- ✅ **Both SQLSTATE shapes** — the raw-query violation path is tested for both places a Prisma error
  carries the SQLSTATE
- ✅ **Published-artifact gates** — `check:exports`, `check:runtime` (one shared runtime under `import` and `require()`)
  and `check:published`, which compiles this README's snippets against `dist/`

```bash
pnpm test          # unit tests
pnpm test:cov      # unit tests with the 100% coverage gate
pnpm test:e2e      # end-to-end against PostgreSQL (requires Docker)
pnpm mutation      # Stryker mutation testing (break: 100)
pnpm typecheck     # tsc strict check
pnpm lint          # ESLint
pnpm build && pnpm size   # bundle-size budgets
```

---

## 📖 API Reference

The sections above document each of these with a runnable example. This is the index.

### Services

| Service                | Surface                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `MeteringService`      | `meter<T>` · `record` · `estimateCost` · `hold` · `capture` · `release` · `restoreReleasedHold` · `reverse` · `getStatus`            |
| `LedgerService`        | `append` · `query` · `findById` · `findByIdempotencyKey` · `findExpiredHolds` · `sumCost` · `transition` · `reverse` · `verifyChain` |
| `WalletService`        | `getBalance` · `grant` · `debit` · `refund` · `adjust` · `settleAdjustment` · `getEntries` · `reconcile`                             |
| `BudgetService`        | `upsertBudget` · `removeBudget` · `list` · `status` · `consume` · `release` · `adjust` · `rotateWindow` · `reconcileWindow`          |
| `PricingService`       | `resolveRate` · `upsertPrice` · `getPriceHistory` · `seedFromSnapshot`                                                               |
| `UsageReportService`   | `summarize` · `export`                                                                                                               |
| `StreamUsageCollector` | Accumulates streamed chunks; prefers the provider's final usage over its own count                                                   |

`LedgerService.query` and `sumCost` take a `LedgerFilter`. A custom `ILedgerStore` MUST apply every field it receives, `correlationId` included, in both calls; a store that ignores one returns unfiltered rows.

#### Verifying the hash chain

`LedgerService.verifyChain(tenantId, from?, to?)` resolves to a `ChainVerification`:

- `{ valid: true, unchainedCount, chainStartsAtRecordId?, forks? }` — every hashed record recomputes and,
  without `from`/`to`, the hashed records form one chain. `forks` lists records that name the same
  predecessor; a fork does not invalidate the chain, but one among records the official adapter wrote
  since 1.1.8 is unexpected (it links each record to the single tail under a per-tenant lock), so
  investigate it. Older forks, such as a hold that settled after a later record, are benign.
- `{ valid: false, brokenAtRecordId, unchainedCount }` — a record that fails: a removed hash, a
  changed record or, without `from`/`to`, a gap or a chain that does not start at a genesis record.
- `{ valid: false, status: 'never-enabled', unchainedCount }` — no settled record carries a hash; the
  chain was never on for this tenant, which is not evidence of tampering.

Enable `ledger.hashChain` before the first write: records written earlier are **unchained**, counted
in `unchainedCount`, and neither verified nor protected. What it does not catch:

1. A record no other record names as its predecessor can be deleted undetected: the newest record, and
   a hold that settled while a later-created record was already hashed.
2. The chain is unkeyed, so someone with write access who recomputes the whole tail is not detected;
   anchor the latest hash outside the database.
3. A rising `unchainedCount` after enabling is a signal to investigate; a rolling deploy with mixed
   `hashChain` settings can also cause it.
4. With `from` or `to`, only each record's own hash is checked, not the links between records.

A `valid: false` on records written by 1.1.11 or earlier on Prisma 6 under a non-UTC session zone is a
known date shift, not tampering; see the 1.1.12 entry of the [changelog](./CHANGELOG.md).

### Decorators, helpers and catalogs

| Export                                                                                         | Role                                                                                                                       |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `@Meter` · `@RequireBudget` · `@AiFeature(name)`                                               | Handler metadata read by the interceptor and the guard; `@AiFeature` only tags the feature name                            |
| `deriveIdempotencyKey` · `toJsonSafe` · `formatNanoUsd`                                        | Idempotency key from content, `bigint` to decimal strings for JSON, and display formatting                                 |
| `floatUsdToNanoUsd` · `perMillion` · `computeCostNanoUsd`                                      | The money math: the only float-to-`bigint` entry, a cost at a nano-USD-per-million rate, and a usage priced against a rate |
| `applyMarkup` · `resolveMultiplier4dp`                                                         | A markup applied in exact `bigint`, and a multiplier validated and rounded to 4 decimal places                             |
| `isLegalLedgerTransition` · `isLegalTransitionPatchKey`                                        | The ledger lifecycle rules a custom store can reuse: which status changes and which columns each may touch                 |
| `PROVIDER_IDS` · `SERVICE_TIERS` · `AI_OPERATIONS` · `TOKEN_CATEGORIES` · `WALLET_ENTRY_TYPES` | The catalogs the types are derived from                                                                                    |
| `CounterValueOutOfRangeError` (`./redis`)                                                      | Thrown when a counter value leaves the safe-integer range; the budget service then falls back to the database consume      |

### Capabilities

The module registers one contributor of the `@bymax-one/nest-core` capability contract, so a host that boots `BymaxCoreModule.forRoot({ capabilities: { enabled: true } })` can list what this package provides. The contract is declared inside this package; nothing is imported from `@bymax-one/nest-core`, which stays optional. `BYMAX_AI_TOKENS_CAPABILITIES` lists the names and `AiTokensCapabilityName` is their union. Every name is always reported, switched on or off, and the contribution carries names and flags only: no option value, store, currency, rate or identifier.

| Name                  | Enabled when                         | Public |
| --------------------- | ------------------------------------ | ------ |
| `aiTokens`            | the module is registered             | no     |
| `aiTokens.wallets`    | the `wallets` options block is set   | yes    |
| `aiTokens.budgets`    | the `budgets` options block is set   | no     |
| `aiTokens.settlement` | `settlement.enabled` (on by default) | no     |
| `aiTokens.hashChain`  | `ledger.hashChain` is `true`         | no     |
| `aiTokens.content`    | the `content` options block is set   | no     |
| `aiTokens.telemetry`  | the `telemetry` block has a `sink`   | no     |

Only `aiTokens.wallets` is public, because a client uses it to decide whether to render balance screens. The budgets name stays hidden: a public "budgets off" would tell an outsider that spend is uncapped. A client reads limit screens through its own authenticated route. Register `BymaxAiTokensModule` once per application: a second `forRoot` would claim the capability name `aiTokens` twice, and `@bymax-one/nest-core` refuses that at bootstrap.

### Injection tokens

`BYMAX_AI_TOKENS_OPTIONS` (the resolved options) and the port tokens `BYMAX_AI_TOKENS_LEDGER_STORE`,
`_PRICING_STORE`, `_WALLET_STORE`, `_BUDGET_STORE`, `_BUDGET_COUNTER`, `_TOKENIZER`, `_TELEMETRY`,
`_EVENT_SINK`, `_CONTENT_STORE` and `_LOGGER`. The wallet and budget tokens exist only when their
options block is set (with `forRoot`; `forRootAsync` always exports them).

---

## 🧯 Settlement and its limits

A capture, a release and a reversal commit to the ledger first and run their effects after: the wallet legs and the budget
legs. A marker row in `ai_usage_effects_owed`, written by the same statement as the write, records that the effects are owed, so
a crash between the two no longer strands them. The ledger table itself gains no column. Each tick of the reaper finishes a batch of the rows whose marker is older than
`settlement.graceSeconds`. Each leg is keyed by what causes it, so running it again moves nothing, and two replicas
sweeping at once hold no lock between them. The sweep re-emits the event a write owes, at least once, so a consumer must be
idempotent on the record id. The three marker calls (`findEffectsOwed`, `findEffectsOwedFor`, `clearEffectsOwed`) are required
of every store: a store without one is refused at boot with `AI_TOKENS_INVALID_CONFIG`, whose reason names the missing call.

**A reversal that fails part-way.** `reverse()` writes the compensating record, annotates the original and then refunds and
releases; these are separate calls, not one transaction. It survives a crash at any of those points with the sweep on. You
start nothing: the module's hold reaper runs the sweep from application bootstrap, every `holds.reaperIntervalSeconds`
(default 300), over markers older than `settlement.graceSeconds` (default 300), 100 rows a tick. With
`settlement.enabled: false` no sweep runs.

- Failed before the original was annotated: call `reverse()` again. It completes, with one compensating record.
- Failed after the original was annotated: a retry answers `AI_TOKENS_IDEMPOTENCY_CONFLICT`, and the sweep finishes the
  refund and the release. With `settlement.enabled: false`, what did not run stays undone.

**Known limit.** With `settlement.enabled: false`, a leg that fails after the ledger commit is not finished by anyone: the record is posted at its actual cost while the wallet keeps the hold's reserved debit, and a second capture returns the posted record without running the leg again.

The same switch turns off the two give-backs described below. A wallet debit that a keyed `hold()` or enforced `record()` left with no ledger row is not refunded, and a budget reference that an attempt left behind is not released, so its window goes on counting a call nobody owns.

`LedgerService.transition(id, 'posted', 'reversed')` refuses a compensating record with `AI_TOKENS_IDEMPOTENCY_CONFLICT`, as `reverse()` does. Only that transition reads the record; a settlement or a release makes the store calls it made.

The budget has a second sweep on the same tick. A keyed budget movement holds one reference per attempt, and an attempt that
dies between taking the movement and writing its ledger row leaves its reference, so the window counts a call nobody
owns. The sweep lists the references an attempt left that are older than the grace, looks at the ledger row under each key,
and gives each one verdict: it gives the movement back when no row is the same call (the window loses it once), keeps it
under the committed name when the row is the same call (a committed call is never under-counted), and leaves alone a
reference that already belongs to a live row. A hold's committed reservation is given back only when its row was
released, and only once it is older than the hold TTL plus the grace. A tick walks a bounded number of pages from a cursor
that wraps, so the references of live calls cannot starve the ones that need a verdict. It also deletes what no longer
protects anything: applications given back, and applications whose row ended and owes no effects, once they are older than
`settlement.retentionSeconds`. A pending hold's reference is never deleted. A store without the optional
`findStaleReferences`, `pruneApplication` and `pruneGivenBack` calls leaves that part inactive.

The reaper also gives back **orphan wallet debits**. A keyed `hold()` or enforced `record()` whose ledger append failed keeps
its wallet debit so that a retry replays it; a call that is never retried leaves the debit with no ledger row. A tick lists
the debits whose key belongs to a hold or a record, older than `settlement.graceSeconds` and younger than
`settlement.retentionSeconds`, looks at the row under each key, and for a key with none appends a released claim row that owes
the refund, then refunds the wallet once. The claim row carries the wallet's tenant and the fixed value `orphan-claim` as its
provider, model and feature, is never counted by a usage report, a cost summary or a budget, and refuses a later call on the
same key with `AI_TOKENS_IDEMPOTENCY_CONFLICT`. The budget half of such a call is the budget-reference sweep's. A wallet store
without the optional `findDebitsBefore` leaves this part inactive, and the reaper says so once at boot.

A read that asks for `status: ['released']` returns claim rows together with released holds. A claim row has the provider and the feature `orphan-claim`, so filter on them client-side, or list the features you want with `features: [...]`; there is no filter for "not equal".

The Prisma store's listing reads `ai_wallet_entries` across wallets in `(createdAt, id)` order, a bounded number of pages per reaper tick. No shipped index leads with `createdAt`, so on a large table each page is a scan of the whole table. A
host with a large wallet table should add this partial index, created with `CONCURRENTLY` so that it does not block wallet
writes, which means outside a transaction and so outside a migration tool that wraps its files in one. The listing is correct
without the index and slower on a large installation:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ai_wallet_entries_debit_createdAt_idx" ON "ai_wallet_entries" ("createdAt", "id" COLLATE "C") WHERE "type" = 'debit';
```

Limits you can rely on:

- For the owed effects and the budget references, the grace is a performance knob, not a correctness bound: a sweep that
  reaches a row while the inline path is still running its effects only repeats keyed legs that move nothing. The give-back of
  orphan debits is the exception, below.
- The effects are exact for the wallet and the budget and at-least-once for events and spans.
- While one step of a call is stuck for longer than the grace (a wallet debit or an append that does not return), the
  sweep gives its movement back and the window does not count the call, so another call can be admitted under the limit
  and the window can end above it. The call is counted in the end: its commit takes the movement again, without limits.
  Nothing is added to prevent it: a heartbeat would cost a write per running attempt, and a declared maximum duration would
  turn a number you have to guess into a correctness bound.
- The sweep corrects the budget window, not the live counter of a Redis counter store: a counter keeps what the fast path
  added until the window rotates, and the database decides whenever the counter is stale-high.
- A keyed `record()` row that won a race against a `hold()` on the same key is posted like a captured hold, and the sweep
  cannot tell them apart: it keeps the hold's reservation counted until its window rotates. It needs that race on one key,
  and the over-count fails closed.
- Do not use the same idempotency key for a `hold()` and a `record()`. They debit the wallet under different keys, and when a
  call of one kind posts its row first, the sweep finds a row under the key and leaves the orphan debit of the other kind,
  for the same reason: a posted row cannot be told apart from a captured hold that shares its debit.
- The record of a movement is deleted after the retention. A key is replayed from its ledger row, which holds the
  call, so a replay after the retention takes no budget movement.
- While a row of a tenant has owed its effects for longer than the retention, the records of that tenant's given-back movements
  are kept, because a retry of that row's release or reversal needs them to give nothing back twice; the deletion resumes when
  the marker clears. The other tenants are pruned as usual. A marker that never clears keeps its tenant's records until it is
  settled, and the tick says so in one line, `given-back pruning skipped for <n> tenant(s): an owed marker is older than the
retention`, so the tables do not grow unseen. A store without the optional `pruneGivenBackExcept`, or a tick whose listing of
  markers may be cut at a page, pauses the deletion for every tenant and logs `given-back pruning skipped: an owed marker is older
than the retention`.
- For `record({ enforce: true })` and `hold()` with a key, the grace is a correctness bound: it must exceed the longest wallet
  debit or ledger append of a call. A call whose append lands after the sweep claimed its key is refused with the idempotency
  conflict, and the library logs `AI_TOKENS_ORPHAN_CLAIM_LATE_APPEND` with the `claimId`; the debit was already given back. No
  multiplier is applied to the grace.
- A wallet debit older than `settlement.retentionSeconds` with no ledger row is outside what the sweep repairs, like a stuck
  step older than the retention.
- A step of a call that stays stuck for longer than the grace plus the retention is outside what the sweep repairs: its
  movement was given back and its record deleted, so its commit finds no record, counts nothing, and a later
  `reconcileWindow` counts the call from its ledger row. Keep the retention longer than any call can run.

---

## 🛠️ Admin Reads

The `./admin` subpath adds read-only views for an administration screen (`AiTokensAdminService`) and validated writes (`AiTokensAdminActionsService`). It imports the main entry by its published name, needs no peer beyond the main module, and is imported next to a `BymaxAiTokensModule` that is already configured. `AiTokensAdminService` never writes; `AiTokensAdminActionsService` is the only part of the subpath that does. `pnpm check:admin-readonly` is a policy gate that keeps a writing call out of the reads in `src/admin/`, and allows only `grant`, `adjust`, `upsertBudget`, `removeBudget`, `rotateWindow` and `upsertPrice` in `src/admin/actions/`; it is not a proof that no write can happen.

```ts
import { Module } from '@nestjs/common'
import { BymaxAiTokensModule } from '@bymax-one/nest-ai-tokens'
import { PrismaAiTokensStore } from '@bymax-one/nest-ai-tokens/prisma'
import { BymaxAiTokensAdminModule } from '@bymax-one/nest-ai-tokens/admin'

@Module({
  imports: [
    BymaxAiTokensModule.forRootAsync({
      useFactory: (prisma: PrismaService) => ({ store: new PrismaAiTokensStore(prisma) })
    }),
    BymaxAiTokensAdminModule.forRoot({ maxPageSize: 100, timeoutMs: 5_000 })
  ]
})
export class AppModule {}
```

`AiTokensAdminService.describeConfig()` answers the running configuration as plain JSON: money is a decimal string of nano-USD, a markup policy is reported as `{ kind: 'policy' }` without its function, and no store, secret or callback is shown. `capabilities` says what the store behind the module can serve, read from the methods it really has. A wallet or budget capability is off while that feature is off.

| Option                 | Default                                | Bound            | Meaning                                                                   |
| ---------------------- | -------------------------------------- | ---------------- | ------------------------------------------------------------------------- |
| `defaultPageSize`      | `50`                                   | 1 to 1000        | Page size when a read omits `limit`                                       |
| `maxPageSize`          | `200`                                  | 1 to 1000        | Largest `limit`; a larger one is refused, never clamped                   |
| `maxWindowMs`          | 366 days                               | up to 3650 days  | Largest `to - from` of a windowed read                                    |
| `maxGroups`            | `1000`                                 | up to 100000     | Groups one usage summary may hold                                         |
| `maxExportRows`        | the module's `reporting.maxExportRows` | up to 10000000   | Rows of one export                                                        |
| `timeoutMs`            | `10000`                                | up to 2147483647 | Bound of one read, and of how long a returned export stream may go unread |
| `creditDecimals`       | `6`                                    | 0 to 9           | Fractional digits of every credits string, cut (not rounded) to that many |
| `maxConcurrentExports` | `4`                                    | 1 to 64          | Exports one admin instance holds at once, for all tenants                 |
| `isGlobal`             | `false`                                | —                | Make the service injectable everywhere                                    |

A value out of bound stops boot with `AI_TOKENS_INVALID_CONFIG`.

**Wallet reads.** `getWalletSummary`, `listWalletEntries`, `listWallets` and `listWalletsAcrossTenants` read wallets and never write: a read of an owner without a wallet answers zeros and does not create one. Every read names a `tenantId` taken from your verified auth context, and the one that names none, `listWalletsAcrossTenants`, is a method of its own, so no route reaches it by leaving a field out. A list answers `{ items, nextCursor }`; the cursor is opaque, not signed, and bound to the query that made it, so another tenant, owner, order or filter refuses it with `AI_TOKENS_INVALID_QUERY`. Money comes as a nano-USD string and a credits string. `held` is `null`, never `"0"`, when the store cannot tell what is held, and `expiring` is `null` when it cannot split the balance. The reads need store methods that are optional on `IWalletStore`; a list or an entries read on a store without its method is answered `AI_TOKENS_NOT_SUPPORTED`, and a read never falls back to another store method. A summary on a store without `heldFor` answers `held` as `null`. "Balance plus held" is what the balance would be if every hold were released; it is not a guarantee. The balance and the held amount are separate reads, a hold can be placed, captured or released between them, and a capture settles at the actual cost, which is not the held amount. A text argument that holds a control character or a lone surrogate is refused, so an id that holds one cannot be read through `./admin`. **What `timeoutMs` and a `signal` end.** They end the wait of the caller, which gets `AI_TOKENS_STORE_UNAVAILABLE` with `details.reason` `'timeout'` or `'aborted'`; the statement the store sent keeps running in the database until it finishes or the `statement_timeout` of the pool ends it (see "Set a connect timeout on the database client", under Error Codes). Set a `statement_timeout` on the `pg` pool no greater than `timeoutMs`, so that the database stops what the caller has stopped waiting for. A statement the database ended is answered `AI_TOKENS_STORE_UNAVAILABLE` too, without `details.reason`.

**Usage reads.** `summarizeUsage` groups one tenant's posted and reversed usage by one or two of `feature`, `model`, `provider`, `operation`, `scope`, `day` and `month`, orders the groups by `billedCost`, `calls` or `totalTokens` (largest first, equal measures by key), and answers `{ items, nextCursor, totals }`; `totals` covers the whole filter, not the page. Totals and groups carry `inputTokens`, `outputTokens` and `billedCostCredits`, the last `null` while wallets are off. Its window needs both `from` and `to`, so no read aggregates the whole ledger; `to` is exclusive. It reuses `summarize` of the store, which is optional on `ILedgerStore`, so a store without it is answered `AI_TOKENS_NOT_SUPPORTED`, and a read never falls back to `query`. Summary rows carry no tenant: isolation of `summarizeUsage` is the store's contract, so a store must apply the `tenantId` it is given. The read asks the store for at most `maxGroups + 1` groups (the optional third argument of `summarize`) and refuses a result of more than `maxGroups` groups with `AI_TOKENS_LIMIT_EXCEEDED`, never cut, and a refusal reads no grand total. **Known limit.** The limit bounds the groups the store returns, not what the database reads: it may still read every matching record, so a narrower filter or window and the time limit are what bound the scan. A custom store either returns exactly `min(limit, number of groups)` groups or ignores the argument and returns every group, and one that ignores it is refused by the same count after it has answered every group; a store that caps at a lower number of its own makes the read drop groups while `totals` still counts them. A group value is the text a record carried, empty or up to 256 UTF-16 units (a record refuses a longer text, or one with a control character, when it is written, except through `LedgerService.append` or a write straight to the store, which do not check it, so a new row can also carry a longer text; a `scope` value is `type:id`, so it can be longer), and the cursor holds the last group of a page as text of at most 4096 characters in all. A row stored before that bound can carry a longer text: a page with a next page that ends on its group, when the key does not fit the cursor, is refused with `AI_TOKENS_INVALID_QUERY`; use a smaller `limit` or a narrower filter so that group falls inside a page. `getUsageRecord` answers one record of one tenant as a view without its idempotency key, request id, correlation id or hash chain, or `null` when the tenant has none with that id; it needs `findByIdForTenant` on the store and never looks an id up without its tenant.

**Parameters.** Every admin read and export takes only the names its documentation lists, at the top level of its parameters: any other name is refused with `AI_TOKENS_INVALID_QUERY`, `details.argument` naming it (cut to 64 characters, never its value; `params` when the name holds a control or format character, a line or paragraph separator, or a cut surrogate), so a misspelled `kinds` or `filters` cannot read as absent and widen the answer. Only the object's own names are checked. The `owner` and the `scope` hold `type` and `id` and nothing else: another name is refused with `details.argument` `owner` or `scope`, as one in `filters` is with `filters`. Pass only the named members; do not spread a request body into a read. The exports still accept `limit` and `cursor` and do not use them.

**Budget and price reads.** `listBudgets` pages one tenant's budgets (filter by scope type, scope id and feature; expired ones only with `includeExpired`) and shows, for each, the cap, the window it is in at the read's clock and what that window has spent; `getBudget` answers one budget of one tenant, or `null` for an id the tenant does not own. Expired budgets are dropped after the store's page, so a page can hold fewer than `limit` budgets, even none, and still carry a `nextCursor`: keep following it. A read never writes and never rotates a window: a window that rolled over shows zero spend. `listBudgets` needs `IBudgetStore.listByTenant` and `getWindow`, `getBudget` needs `findBudgetById` and `getWindow`; a store without one is answered `AI_TOKENS_NOT_SUPPORTED`. `listPrices` pages the price rows in effect at an instant (`at`, default now; `includeScheduled` adds rows not yet in effect) and needs `IPricingStore.listPricesAt`. Price versions are platform-wide, not scoped to a tenant, so `listPrices` takes no tenant and refuses a `tenantId` with `AI_TOKENS_INVALID_QUERY`. Without `at`, a walk stays at the instant its first page was read at, which every cursor carries; that instant is the caller's to choose, so a host that must pin it passes `at`. **Replicas.** `resolveRate` keeps its answers in the memory of the process for up to `pricing.cacheTtlMs` (300000 ms by default), and `upsertPrice` clears only the cache of the process that ran it, so another replica can bill a call with the row it had cached for up to that long after a price changes; a price that starts later takes over at its date on every replica only when it was saved at least `pricing.cacheTtlMs` before that date: a replica that cached the row in force before the price was saved does not know the new row, so it can bill the old one for up to `pricing.cacheTtlMs` after the save, past the date. `listPrices` reads the store and has no such delay. `windowStartFor`, `resetsAtFor` and `buildStatus` are exported from the main entry for these reads; they are not part of the supported API.

**Exports.** `exportWalletEntries(params, format, options?)` and `exportUsageSummary(params, format, options?)` answer a Node `Readable` of one wallet's entries or of one usage summary, as `'csv'` (RFC 4180, CRLF line ends, a header row) or `'json'` (one array of objects; `[]` when empty). `params` is the read's own (`listWalletEntries` or `summarizeUsage`), and its `limit` and `cursor` are not used: the export starts at the first row and reads all of them. Each member of `params`, and the `actor` of `options`, is read once, by name, before the store is read, so a getter or an inherited member counts and an edit the host makes to its objects while the export runs does not change what is exported or what the event says; a bad `actor`, or a name the options do not take, is refused after the read, before any event or stream. The rows are read in full before the stream is returned, at most `maxExportRows`, and each page is kept as the values of its cells in one buffer and parsed one page at a time as the stream is read; a result with more is refused with `AI_TOKENS_LIMIT_EXCEEDED` (`details.argument` is `maxExportRows`) and no stream is returned, so a refused export has no partial file. A usage export takes one more member, `columns`: the totals to write, after the grouping dimensions and in the order given, from `calls`, `inputTokens`, `outputTokens`, `totalTokens`, `rawCostNanoUsd`, `surchargeNanoUsd`, `billedCostNanoUsd`, `billedCostCredits` and `cacheSavingsNanoUsd`. Without it the file has the six totals it has always had (`calls`, `totalTokens`, `rawCostNanoUsd`, `surchargeNanoUsd`, `billedCostNanoUsd`, `cacheSavingsNanoUsd`), byte for byte; a list without the cost columns writes a CSV and a JSON in which no cost name or value appears, which is the file to hand to a tenant. An unknown name, a repeated name, an empty list or one that is not a list is refused with `AI_TOKENS_INVALID_QUERY` (`details.argument` is `columns`) before anything is written or audited. `billedCostCredits` is empty in CSV and `null` in JSON while wallets are off. The usage read `summarizeUsage` does not take `columns`. Money columns are decimal strings of nano-USD, as in the reads, and a count is a number. In CSV, a text cell that starts with `=`, `+`, `-`, `@`, a tab, a carriage return or a line feed is written with a leading apostrophe so a spreadsheet does not run it as a formula; a number or amount column is never changed, so `-500` stays `-500`. JSON is written as it is. Each export that passes the row cap records one `ai_tokens.audit` event with the action `ai_tokens.admin.export`, the export (`walletEntries` or `usageSummary`), `tenantId`, `format`, `rows` and the slice that was read (a wallet export: the `owner`, and `from`, `to` and `kinds` when given; a usage export: `from`, `to`, `groupBy`, the `columns` when the caller gave a list, the `scope` when given, and the `filters`), and the `actor` of `options` (the operator, from your verified auth context); a refused or failed export records nothing, and an audit hook that fails never fails the export. The groups of a usage summary come from one read of the store, so they are one snapshot, bounded by `maxGroups` as well as `maxExportRows`; a wallet export reads its entries page by page, so an entry posted while it runs may or may not be in it. An admin instance holds at most `maxConcurrentExports` exports at once, a wallet and a usage export alike: the slot is taken before the first store read, after the parameter names, the `format`, the `tenantId` and the owner, window, kinds, dimensions, scope and filters are checked and before `order`, `orderBy`, `signal` and the `actor` are, so a full instance answers `AI_TOKENS_EXPORT_BUSY` (503, retryable) to a call with a bad `order` or `actor`, before any read and without an audit event. The slots are shared by all tenants of the instance, and a consumer that keeps reading, however slowly, keeps its slot: a host that lets tenant users export limits exports per tenant and bounds the total time of a download itself. The memory an export holds is about the size of its encoded rows until its stream closes, and rows are held by every export in flight: 1,000,000 minimal rows hold about 160 MiB, so four at once hold about 640 MiB in one process; size `maxExportRows` and `maxConcurrentExports` to the memory of the process. The slot returns when the export fails, and when its stream ends, fails or is destroyed. Two limits destroy a stream without an error, so its slot returns and a reader that comes late gets `ERR_STREAM_PREMATURE_CLOSE`; over chunked HTTP/1.1 and over HTTP/2 the file is detectably incomplete, but an HTTP/1.0 response with no `Content-Length` ends like a complete one: a stream not read within `timeoutMs` of being returned, and a stream that has been read and then goes 60 seconds without a further read (a fixed limit, not an option), which is what frees the slot of a client that left a response written with a bare `.pipe()`. A consumer that pauses longer than 60 seconds between reads therefore gets `ERR_STREAM_PREMATURE_CLOSE`; a stream that keeps being read is never cut, however long the export runs. Prefer `pipeline` to a bare `.pipe()`, which leaves a response unfinished when the stream is destroyed. A Nest `StreamableFile` is written by the platform adapter, not by your pipeline: with `@nestjs/platform-express` 12.7.3 a stream destroyed without an error after its first rows leaves the response unfinished until the client or the server's own timeout closes the connection, so a host that returns the export in a `StreamableFile` bounds the response itself, or takes the response with `@Res()` and writes it with `pipeline`, which ends the response as aborted: `import { pipeline } from 'node:stream/promises'`, then `res.setHeader('content-type', 'text/csv'); await pipeline(await admin.exportWalletEntries(params, 'csv', { actor }), res)`. Known limit: the time bound of a wallet export is the one of each page, not of the whole export.

**`PrismaAiTokensStore` and the admin reads.** It implements the optional store reads the admin plane uses, so `describeConfig().capabilities` reports them as `true` (`walletListing`, `entryCursor` and `balanceBreakdown` need `wallets` on, `budgetListing` needs `budgets` on). `listPricesAt` answers, for each `(provider, model, operation, serviceTier)`, the row in force at `at` (the row with the latest start among those in force, and never a row that ends where it began) and, with `includeScheduled`, the rows that start after it, in key order with an exact cursor. A `modelPrefix` is compared literally: a `%`, an `_` or a `\` in it matches itself. Measured on PostgreSQL 16 with 50,000 rows (10,000 tuples of five versions), a first page of 25 with no filter reads the whole table (a sequential scan, about 20 ms), and the cost follows the rows left after the cursor, not the page size; a `provider` filter or a cursor near the end of the key is served by the table's composite index (under 3 ms), whereas the escaped `LIKE` of `modelPrefix` is not an index condition in a default collation such as `en_US.utf8`, so it is applied as a filter to the rows the provider or the cursor selected. No index was added for it: filter by `provider` as well when the table is large.

`listWallets` reads each wallet's `nextExpiresAt` at the clock the admin passes (`now` of the query), so a replica and the page agree on what is about to expire. It is the earliest end among the grants in effect and not run out at that instant, so it can name a grant the stored balance does not include yet. A store given no `now` reads its own clock. A wallet page is cut on its key `(tenantId, ownerType, ownerId)` before any figure is looked up; an owner-type filter without a tenant has no index of its own and may walk that key. `listBudgets` reads in the order `(createdAt, id)` through the index of migration `0006` (a store without that migration is correct, only slower).

The actions (`grantCredits`, `adjustBalance`, `upsertBudget`, `removeBudget`, `rotateBudgetWindow`, `upsertPrice`) go through the services and do not depend on these methods. A custom store that implements the methods serves the reads above.

**Controllers.** The library has no controller: you mount the reads behind your own guards, and a route without a guard publishes every tenant's spend to whoever can call it. The tenant and the owner come from
the verified request (`req.auth` below, which your guard fills from the session), never from a body, a query or a path. What
the request does give is a page (`limit`, `cursor`), a day and an operator's `modelPrefix`, each taken by name. The views hold no
`bigint`, so a controller returns them as they are, except a usage summary or a usage record: their `rawCostNanoUsd`,
`surchargeNanoUsd` and (in a summary) `cacheSavingsNanoUsd` are the operator's provider cost and margin, so the tenant route
below names the billed members it returns.

```ts
import type { CanActivate } from '@nestjs/common'
import { Controller, Get, Inject, Injectable, Param, Query, Req, UseGuards } from '@nestjs/common'
import { AiTokensAdminService } from '@bymax-one/nest-ai-tokens/admin'

// Stand-ins that refuse everyone: replace each with your own guard, which verifies the session and fills `req.auth`.
@Injectable()
class UserGuard implements CanActivate {
  canActivate(): boolean {
    return false
  }
}
@Injectable()
class TenantAdminGuard implements CanActivate {
  canActivate(): boolean {
    return false
  }
}
@Injectable()
class OperatorGuard implements CanActivate {
  canActivate(): boolean {
    return false
  }
}

interface AuthedRequest {
  readonly auth: { readonly tenantId: string; readonly userId: string }
}

/** Only the two page members a client may send; nothing else of the query reaches a read. */
function pageOf(limit?: string, cursor?: string): { limit?: number; cursor?: string } {
  return {
    ...(limit === undefined ? {} : { limit: Number(limit) }),
    ...(cursor === undefined ? {} : { cursor })
  }
}

/** What a customer is shown of a usage total: the calls, the tokens and what was billed, never the cost or the margin. */
function billedOf(totals: {
  readonly calls: number
  readonly totalTokens: number
  readonly billedCostNanoUsd: string
}): { calls: number; totalTokens: number; billedCostNanoUsd: string } {
  return {
    calls: totals.calls,
    totalTokens: totals.totalTokens,
    billedCostNanoUsd: totals.billedCostNanoUsd
  }
}

// A user reads their own credits.
@Controller('me/ai-credits')
@UseGuards(UserGuard)
export class MyCreditsController {
  constructor(@Inject(AiTokensAdminService) private readonly admin: AiTokensAdminService) {}

  @Get()
  summary(@Req() req: AuthedRequest) {
    return this.admin.getWalletSummary({
      tenantId: req.auth.tenantId,
      owner: { type: 'user', id: req.auth.userId }
    })
  }

  @Get('entries')
  entries(
    @Req() req: AuthedRequest,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string
  ) {
    return this.admin.listWalletEntries({
      tenantId: req.auth.tenantId,
      owner: { type: 'user', id: req.auth.userId },
      ...pageOf(limit, cursor)
    })
  }
}

// A tenant administrator reads the tenant.
@Controller('admin/ai')
@UseGuards(TenantAdminGuard)
export class TenantAiAdminController {
  constructor(@Inject(AiTokensAdminService) private readonly admin: AiTokensAdminService) {}

  @Get('wallets')
  wallets(
    @Req() req: AuthedRequest,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string
  ) {
    return this.admin.listWallets({ tenantId: req.auth.tenantId, ...pageOf(limit, cursor) })
  }

  @Get('budgets')
  budgets(
    @Req() req: AuthedRequest,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string
  ) {
    return this.admin.listBudgets({ tenantId: req.auth.tenantId, ...pageOf(limit, cursor) })
  }

  @Get('usage/:day')
  async usage(@Req() req: AuthedRequest, @Param('day') day: string) {
    const from = new Date(`${day}T00:00:00.000Z`)
    const page = await this.admin.summarizeUsage({
      tenantId: req.auth.tenantId,
      from,
      to: new Date(from.getTime() + 24 * 3_600_000),
      groupBy: ['model']
    })
    return {
      items: page.items.map((group) => ({ group: group.group, ...billedOf(group) })),
      nextCursor: page.nextCursor,
      totals: billedOf(page.totals)
    }
  }
}

// Prices are platform-wide: no tenant, and the route is the operator's alone.
@Controller('operator/ai')
@UseGuards(OperatorGuard)
export class OperatorAiController {
  constructor(@Inject(AiTokensAdminService) private readonly admin: AiTokensAdminService) {}

  @Get('prices')
  prices(
    @Query('modelPrefix') modelPrefix?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string
  ) {
    return this.admin.listPrices({
      includeScheduled: true,
      ...(modelPrefix === undefined ? {} : { modelPrefix }),
      ...pageOf(limit, cursor)
    })
  }
}
```

`listWalletsAcrossTenants` is the only read that returns the rows of every tenant without naming one; it, `listPrices` and
`describeConfig` take no tenant, so mount all three on routes of platform operators only, never next to the tenant routes above. The example is type-checked with the rest of the README (`pnpm docs:check`).

`scopeToWalletRef(tenantId, scope)` and the type `ResolvedAiTokensOptions` are exported from the main entry so a read layer resolves a wallet and the running options the way the metering path does. Neither checks anything: `tenantId` and the scope must come from your verified auth context, never from a request body or query.

**Admin actions.** `AiTokensAdminActionsService`, provided and exported by `BymaxAiTokensAdminModule`, holds the writes of the admin plane. It has no controller and no guard: inject it behind your own authorization, and read `actor` from your verified session, never from a request body. `grantCredits(params)` and `adjustBalance(params)` take one object: `tenantId`, `owner` (`{ type, id }`, not a `key`), `amount`, `reason` (1 to 500 characters, trimmed), `idempotencyKey` and `actor`; `grantCredits` also takes `priority`, `effectiveAt` and `expiresAt` (a Date in the future and after `effectiveAt`). `amount` is `{ nanoUsd: '5000000' }` or `{ credits: '1.5' }`, a decimal string in both, within the range of a signed 64-bit integer; a grant must be positive and an adjustment may be negative, and zero (`0`, `-0`, `-0.000`) is refused by both. A manual debit is not limited by the balance or the overdraft: one larger than the balance is written and leaves the balance negative. A debit on a wallet that does not exist is refused with `AI_TOKENS_INSUFFICIENT_CREDITS`, and writes no entry and no wallet. A name the action does not take, or a value it refuses, answers `AI_TOKENS_INVALID_QUERY` with `details.argument` naming the member (`owner.type` or `owner.id` for a part of the owner), before any store call and without an audit event; with `wallets` off both answer `AI_TOKENS_FEATURE_DISABLED`. A repeated `idempotencyKey` for the same wallet returns the stored entry and records no second `ai_tokens.audit` event when the `amount`, `priority`, `expiresAt` and `reason` are the same; `effectiveAt` and `actor` are not compared, so a retry that changes only one of them returns the stored entry unchanged. The same key with another amount, priority, expiry or reason is refused with `AI_TOKENS_IDEMPOTENCY_CONFLICT`, and the same key for another owner or tenant is a different wallet's key and writes a second entry. A grant and an adjustment under one key conflict as well (`AI_TOKENS_IDEMPOTENCY_CONFLICT`: both stores compare the entry type). A key that starts with `activate:` or `expiry:` (the store's own) or with `hold:`, `hold-rollback:`, `record:`, `record-rollback:`, `capture:`, `release:` or `reverse:` (the ones metering writes in the wallet, where an operator entry under `release:<record id>` would make the release of that record conflict and leave held money debited) is refused as `AI_TOKENS_INVALID_QUERY` naming `idempotencyKey`; one that holds any of these words later in the text is accepted. `WalletService.grant()` and `adjust()` still take those keys: only the admin actions refuse them. Each call that writes records one audit event, and an audit hook that fails never fails the action.

**Budget actions.** The same service saves, removes and rotates budgets. `upsertBudget(params)` takes `tenantId`, `scope` (`{ type, id }`), `limit` (`{ amount, tokens, count }`: at least one, a whole number from `0`, and `amount` a `MoneyInput`, `{ nanoUsd }` as a decimal string or `{ credits }` converted at the credit rate of the wallets, so a cap in credits is refused while wallets are off; no row at all is what means unlimited; `0` refuses every call that spends in that dimension under policy `block` and only signals under the others; `count` is at most `2147483647`), `window` (`'day'`, `'week'`, `'month'`, `'total'` or `{ customSeconds }`), `actor`, and optionally `managedBy` (see *Who manages a budget*; it comes from your server code, never from the request), `id` (to replace a budget; leave it out on create), `features`, `anchorAt`, `expiresAt`, `softThresholds` and `policy`. `removeBudget({ tenantId, budgetId, actor, managedBy? })` answers `{ budgetId, removed }`: an id the tenant does not have, another tenant's included, removes nothing, writes nothing and records no audit event. `rotateBudgetWindow({ tenantId, budgetId, actor, managedBy?, newWindowStart? })` answers as `upsertBudget` does and refuses an unknown or foreign id (naming `budgetId`) and a `newWindowStart` later than now with `AI_TOKENS_INVALID_QUERY` (now itself is accepted). A rotation starts a new cycle from `newWindowStart`, for a past date too: the window it zeroes is the one that starts at that date, and the window containing now is worked out from the new anchor, so its spend normally starts again from zero (a month budget with spend on the first of the month, rotated to the tenth of last month, answers zero spend and admits its full cap again). The spend is kept only when the current window of the new cycle starts at the same instant as a window already on record, as when a day budget is rotated to an earlier midnight. On a store without `rotate`, a rotation writes the budget with its new anchor and then zeroes the window that starts at `newWindowStart`: when the zeroing fails, the new cycle is already enforced, that window is not zeroed and no audit event is recorded, and repeating the call with the same `newWindowStart` completes it (when none was given, read `anchorAt` back and repeat with it); the repeat also zeroes what was spent in that window since. That rotation writes back the row it read, so one that overlaps a removal or a save can bring back the removed budget or the old limits; this is a known limit. **A save with an `id` replaces the budget, it does not merge:** a cap you leave out becomes no cap, `features` becomes every feature, `expiresAt` and `anchorAt` are cleared (the anchor a rotation set too, so the current window can change), and `policy` and `softThresholds` go back to the module's defaults, so read the budget first and send every member to keep. Budget ids are one namespace across tenants: a save under an id another tenant holds is refused, which tells the caller it exists, so leave `id` out and let the module make one. `upsertBudget` and `rotateBudgetWindow` answer with the stored budget and `status`, the window it is in, read once after the write and bounded by `timeoutMs`; a window with no row shows zero spend. When that read throws, runs past `timeoutMs` or the store has no `getWindow`, the write stands and its one audit event is recorded, `status` is `null`, and one `AI_TOKENS_ADMIN_BUDGET_STATUS_UNAVAILABLE` line names the budget id; nothing is retried and the action does not throw. A name an action does not take, or a value of the wrong form, answers `AI_TOKENS_INVALID_QUERY` naming it; a value the budget service judges (no limit, a threshold outside (0, 1], a custom window out of range, an id held by another tenant) answers `AI_TOKENS_INVALID_QUERY` naming that argument too; the refusal of a foreign id is mapped when `PrismaAiTokensStore` raises it, and when a store of your own answers another tenant's row to a save that gave an `id` (the service refuses it itself); a store of your own whose `upsert` throws its own refusal cannot set the internal mark, so that one keeps answering `AI_TOKENS_INVALID_CONFIG`; `AI_TOKENS_INVALID_CONFIG` stays for a module that is wrongly configured. Either way nothing is written and no event is recorded; with `budgets` off all three answer `AI_TOKENS_FEATURE_DISABLED`.

**Price action.** `upsertPrice(params)` saves a price version and answers it as a `PriceView`, `scheduled` when it starts after now. It takes `provider`, `model`, `operation` (any but `responses`, which `chat` prices, so a price saved under it would never bill and is refused with `AI_TOKENS_INVALID_QUERY` naming `operation`) and optionally `serviceTier` (the tariff key: no parameter edits a stored row, so every call is a new version that ends the one in force at its start), `rates` (at least one base rate, and a tier rate only with `tierThresholdTokens`; the rates are `inputNanoUsdPerMillion`, `outputNanoUsdPerMillion`, `cacheReadNanoUsdPerMillion`, `cacheWrite5mNanoUsdPerMillion`, `cacheWrite1hNanoUsdPerMillion`, `reasoningNanoUsdPerMillion`, `audioInNanoUsdPerMillion`, `audioOutNanoUsdPerMillion`, `imageInNanoUsdPerMillion`, `imageOutNanoUsdPerMillion`, `tierInputNanoUsdPerMillion` and `tierOutputNanoUsdPerMillion`, each a decimal string of whole nano-USD, `^[0-9]{1,30}$`, and a number is refused), `unitRates` (non-token line items by the exact key the normalizer emits, same grammar), `tierThresholdTokens` (a whole number up to `2147483647`), `effectiveFrom` (a Date; now when absent, and one over 5 s in the past is refused with `AI_TOKENS_INVALID_QUERY` naming `effectiveFrom`), `reason` (required, 1 to 500 characters once trimmed), `actor` (required) and `replaceScheduled` (a boolean). **A base rate you leave out is 0, not kept from the version in force**, so send every rate to keep; an explicit `'0'` is a rate, but rates holding only tier rates are refused with `AI_TOKENS_INVALID_QUERY` naming `rates`. `unitRates` and `tierThresholdTokens` left out are not kept from the version in force either. The two tier rates are the exception: left out they are stored as `null`, the view answers `null`, and a call above `tierThresholdTokens` bills the base rate; the threshold is judged on the whole prompt, audio and image input included, and the tier rates replace only the input and output rates, so audio and image keep their own; a tier rate sent without `tierThresholdTokens` is refused, since it could never apply. A version dated on or before one that is still scheduled is refused with `AI_TOKENS_INVALID_QUERY` naming `replaceScheduled` unless `replaceScheduled` is `true`, which ends the scheduled ones where they began. A rate, a unit rate included, past the signed 64-bit range is refused with `AI_TOKENS_INVALID_QUERY` naming `rates.<name>` or `unitRates`, before the store is written. A name the action does not take or a value of the wrong form answers `AI_TOKENS_INVALID_QUERY` naming it, with nothing written and no event recorded; each accepted save records one `ai_tokens.audit` event of action `ai_tokens.price.upserted` with the `actor` and the `reason`. The version is stored with source `manual`. A price reaches every tenant and markup is global: no action sets it, so mount the service behind an operator-only guard. The types `UpsertPriceParams` and `PriceRateField` come from `@bymax-one/nest-ai-tokens/admin`, as do the parameter types of the reads (`WalletSummaryParams`, `UsageSummaryParams`, `BudgetsParams`, `PricesParams` and the others): the reads take `unknown` and check it in full, and the types are what a caller writes the request against.

`expiresAt` must be after now, so a retry of a grant that has since expired is refused with `AI_TOKENS_INVALID_QUERY` naming `expiresAt`: it writes nothing, records no second event, and the first grant stands. The `reason` is stored with the entry, so the wallet's owner sees it wherever your screen shows the wallet's history: write it for that reader. `actor` is recorded as given: take it from the verified session, and mount the service behind a guard of your own, since it has no controller and checks no role. The parameter types `GrantCreditsParams`, `AdjustBalanceParams` and `MoneyInput` come from `@bymax-one/nest-ai-tokens/admin`:

```ts
import type {
  AiTokensAdminActionsService,
  GrantCreditsParams
} from '@bymax-one/nest-ai-tokens/admin'

async function welcome(actions: AiTokensAdminActionsService, session: { userId: string }) {
  const params: GrantCreditsParams = {
    tenantId: 'acme',
    owner: { type: 'user', id: 'u_42' },
    amount: { credits: '25' },
    reason: 'Welcome credit',
    idempotencyKey: 'grant:u_42:welcome',
    actor: session.userId,
    expiresAt: new Date(Date.now() + 30 * 24 * 3_600_000)
  }
  return actions.grantCredits(params)
}
```

---

## 🚫 What This Library Does NOT Do

- It never calls a model: normalizers read the plain object your provider SDK returned.
- It stores no prompt or completion text; the only path is your own opt-in `IContentStore`.
- It ships no OpenTelemetry sink, no `IContentStore` implementation and no migration runner: you apply
  the SQL, and you bring the sink and the content store.
- It ships no admin screen and no admin HTTP route: `./admin` returns data, and you mount it behind your own authorization.
- It is not tamper-proof: the hash chain detects an edited row, not a rewritten tail.
- It does not read `0` or `null` as unlimited: no budget row is unlimited and `limit = 0` is a hard block under
  policy `block`.

---

## 🤝 Contributing

Pull requests are welcome. Please open an issue first for significant changes.

- Run `pnpm test:cov` and `pnpm lint` before opening a PR.
- Use Conventional Commits for the message.

---

## 🔒 Security Policy

If you discover a security vulnerability, please **do not** open a public issue. Instead, email us
at **support@bymax.one** with details. We take security seriously and will respond promptly. See
[`SECURITY.md`](./SECURITY.md) for the full policy.

---

## 📄 License

[MIT](./LICENSE) © [Bymax One](https://github.com/bymaxone)

---

<p align="center">
  <sub>Built with ❤️ by <a href="https://github.com/bymaxone">Bymax One</a></sub>
</p>
