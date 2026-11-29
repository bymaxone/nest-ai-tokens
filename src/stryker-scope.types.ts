/**
 * @fileoverview The types of the mutation scope data, apart from the spec that checks it, so that a library's
 * `./stryker-scope.data` can name them without bringing the spec and its Jest globals into the TypeScript build.
 *
 * This file is a template of the shared CI repository and is copied byte for byte.
 *
 * @layer tests
 */

/**
 * Why shipped files are not mutated, and the property that justifies it, checked against the files:
 * - `barrel`: re-exports only.
 * - `types`: compiles to nothing.
 * - `constants`: constant data with no logic.
 * - `const-table`: types and `as const` literals only.
 * - `e2e-owned`: judged by an end-to-end suite, not by a unit spec.
 */
export type ExclusionKind = 'barrel' | 'types' | 'constants' | 'const-table' | 'e2e-owned'

/** One reason a group of shipped files is not mutated. */
export interface Exclusion {
  readonly kind: ExclusionKind
  readonly reason: string
  readonly files: readonly string[]
  /** A script that owns the excluded files, when the exclusion is only honest while that script exists. */
  readonly ownedBy?: { readonly packageScript: string; readonly file: string }
}
