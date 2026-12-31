/**
 * @fileoverview The names each admin read takes at the top level of its parameters. A name outside its list is refused, so that a typo
 * such as `kind` for `kinds` never reads as the member being absent and never widens the answer. A spec reads every read through a
 * recording object and fails when a read consumes a name that is not in its list.
 * @layer admin
 */

/** The names each read takes, by read. */
export const ADMIN_MEMBERS = {
  walletSummary: ['tenantId', 'owner', 'period', 'expiringWithinMs', 'signal'],
  walletPeriod: ['from', 'to'],
  walletEntries: ['tenantId', 'owner', 'kinds', 'from', 'to', 'order', 'limit', 'cursor', 'signal'],
  wallets: ['tenantId', 'ownerType', 'limit', 'cursor', 'signal'],
  walletsAcrossTenants: ['ownerType', 'limit', 'cursor', 'signal'],
  usageSummary: [
    'tenantId',
    'scope',
    'from',
    'to',
    'groupBy',
    'filters',
    'orderBy',
    'limit',
    'cursor',
    'signal'
  ],
  usageExport: [
    'tenantId',
    'scope',
    'from',
    'to',
    'groupBy',
    'columns',
    'filters',
    'orderBy',
    'limit',
    'cursor',
    'signal'
  ],
  usageRecord: ['tenantId', 'recordId', 'signal'],
  budgets: [
    'tenantId',
    'scopeType',
    'scopeId',
    'feature',
    'includeExpired',
    'limit',
    'cursor',
    'signal'
  ],
  budget: ['tenantId', 'budgetId', 'signal'],
  prices: [
    'provider',
    'modelPrefix',
    'operation',
    'serviceTier',
    'at',
    'includeScheduled',
    'limit',
    'cursor',
    'signal'
  ]
} as const satisfies Readonly<Record<string, readonly string[]>>

/** The name of a read, as a key of {@link ADMIN_MEMBERS}. */
export type AdminRead = keyof typeof ADMIN_MEMBERS
