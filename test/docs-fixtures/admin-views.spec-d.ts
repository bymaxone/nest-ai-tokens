/**
 * @fileoverview Type-check-only fixture: every view the admin reads return is already safe to send as JSON. No `bigint` and no `Date`
 * appears anywhere in a view, in an array of one or in a page of them, and `JsonSafe` leaves each view as it is. A type that does carry
 * a `bigint` or a `Date` fails the same check, which the `@ts-expect-error` lines below keep honest.
 *
 * Run:  pnpm docs:check   (tsc -p tsconfig.e2e.json includes test/**\/*)
 *
 * This file is never executed; it only needs to compile cleanly.
 */

import type { JsonSafe } from '@bymax-one/nest-ai-tokens'
import type {
  AdminPage,
  AiTokensAdminConfig,
  BudgetActionView,
  BudgetView,
  PriceView,
  UsageGroupView,
  UsageRecordView,
  UsageSummaryPage,
  WalletEntryView,
  WalletOverviewView,
  WalletSummaryView
} from '@bymax-one/nest-ai-tokens/admin'

/** `true` when a `bigint` or a `Date` is reachable from `T` through its members, its array elements or its union branches. */
type HasForbidden<T> = T extends bigint | Date
  ? true
  : T extends readonly (infer U)[]
    ? HasForbidden<U>
    : T extends object
      ? true extends { [K in keyof T]-?: HasForbidden<T[K]> }[keyof T]
        ? true
        : false
      : false

/**
 * A view passes when nothing forbidden is reachable from it and what `JsonSafe` makes of it is still assignable to it, so a controller
 * can return the one where the other is declared.
 */
type IsJsonSafe<T> = true extends HasForbidden<T> ? false : [JsonSafe<T>] extends [T] ? true : false

/** Compiles only when `T` is `true`. */
type Assert<T extends true> = T

export type _Check1 = Assert<IsJsonSafe<WalletSummaryView>>
export type _Check2 = Assert<IsJsonSafe<WalletEntryView>>
export type _Check3 = Assert<IsJsonSafe<WalletOverviewView>>
export type _Check4 = Assert<IsJsonSafe<UsageGroupView>>
export type _Check5 = Assert<IsJsonSafe<UsageSummaryPage>>
export type _Check6 = Assert<IsJsonSafe<UsageRecordView>>
export type _Check7 = Assert<IsJsonSafe<BudgetView>>
export type _Check8 = Assert<IsJsonSafe<BudgetActionView>>
export type _Check9 = Assert<IsJsonSafe<PriceView>>
export type _Check10 = Assert<IsJsonSafe<AiTokensAdminConfig>>
export type _Check11 = Assert<IsJsonSafe<AdminPage<WalletOverviewView>>>
export type _Check12 = Assert<IsJsonSafe<AdminPage<PriceView>>>
export type _Check13 = Assert<IsJsonSafe<readonly BudgetView[]>>

// Negative controls: the check refuses a bigint or a Date at the top, inside an object, inside an array and inside a page.
// @ts-expect-error a bigint is not JSON-safe
export type _Check14 = Assert<IsJsonSafe<{ readonly nanoUsd: bigint }>>
// @ts-expect-error a Date is not JSON-safe
export type _Check15 = Assert<IsJsonSafe<{ readonly at: Date }>>
interface Rows {
  readonly rows: readonly { readonly nanoUsd: bigint }[]
}
// @ts-expect-error a bigint inside an array is not JSON-safe
export type _Check16 = Assert<IsJsonSafe<Rows>>
// @ts-expect-error a Date inside a page is not JSON-safe
export type _Check17 = Assert<IsJsonSafe<AdminPage<{ readonly at: Date }>>>
// @ts-expect-error a view that gains a bigint field stops passing
export type _Check18 = Assert<IsJsonSafe<PriceView & { readonly extra: bigint }>>
