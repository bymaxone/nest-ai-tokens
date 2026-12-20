/**
 * @fileoverview The shapes every admin read shares: the owner of a wallet, the tenant scope a read runs in, and a page of results.
 * @layer admin
 */

/** The owner of a wallet. */
export interface AdminOwner {
  readonly type: 'tenant' | 'team' | 'user'
  readonly id: string
}

/**
 * The tenant and owner a read runs in. A host fills it from its verified authentication context and never from a request body or query
 * string: the library trusts it as given, exactly as it trusts `scopeResolver`.
 */
export interface AdminTenantScope {
  readonly tenantId: string
  readonly owner: AdminOwner
}

/** One page of a read, and the cursor of the next one. */
export interface AdminPage<T> {
  readonly items: readonly T[]
  /** Opaque; `null` on the last page. */
  readonly nextCursor: string | null
}
