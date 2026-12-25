/**
 * @fileoverview Type-check-only compilation fixture for the controller examples of the "Admin Reads" section of README.md: one a user
 * reads their own credits through, one a tenant administrator reads the tenant through, and one an operator reads the price list
 * through. The tenant and the owner come from the verified request in every one, and the views are returned as they are, since a view
 * holds no `bigint`.
 *
 * Run:  pnpm docs:check   (tsc -p tsconfig.e2e.json includes test/**\/*)
 *
 * This file is never executed; it only needs to compile cleanly.
 */

import type { CanActivate } from '@nestjs/common'
import { Controller, Get, Inject, Injectable, Param, Query, Req, UseGuards } from '@nestjs/common'
import { AiTokensAdminService } from '@bymax-one/nest-ai-tokens/admin'
import type {
  AdminPage,
  BudgetView,
  PriceView,
  UsageSummaryPage,
  WalletEntryView,
  WalletOverviewView,
  WalletSummaryView
} from '@bymax-one/nest-ai-tokens/admin'

/** Stand-ins that refuse everyone: replace each with your own guard, which verifies the session and fills `req.auth`. */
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

interface BilledTotals {
  calls: number
  totalTokens: number
  billedCostNanoUsd: string
}

interface BilledUsage {
  items: (BilledTotals & { group: Readonly<Record<string, string>> })[]
  nextCursor: string | null
  totals: BilledTotals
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

@Controller('me/ai-credits')
@UseGuards(UserGuard)
export class MyCreditsController {
  constructor(@Inject(AiTokensAdminService) private readonly admin: AiTokensAdminService) {}

  @Get()
  summary(@Req() req: AuthedRequest): Promise<WalletSummaryView> {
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
  ): Promise<AdminPage<WalletEntryView>> {
    return this.admin.listWalletEntries({
      tenantId: req.auth.tenantId,
      owner: { type: 'user', id: req.auth.userId },
      ...pageOf(limit, cursor)
    })
  }
}

@Controller('admin/ai')
@UseGuards(TenantAdminGuard)
export class TenantAiAdminController {
  constructor(@Inject(AiTokensAdminService) private readonly admin: AiTokensAdminService) {}

  @Get('wallets')
  wallets(
    @Req() req: AuthedRequest,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string
  ): Promise<AdminPage<WalletOverviewView>> {
    return this.admin.listWallets({ tenantId: req.auth.tenantId, ...pageOf(limit, cursor) })
  }

  @Get('budgets')
  budgets(
    @Req() req: AuthedRequest,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string
  ): Promise<AdminPage<BudgetView>> {
    return this.admin.listBudgets({ tenantId: req.auth.tenantId, ...pageOf(limit, cursor) })
  }

  @Get('usage/:day')
  async usage(@Req() req: AuthedRequest, @Param('day') day: string): Promise<BilledUsage> {
    const from = new Date(`${day}T00:00:00.000Z`)
    const page: UsageSummaryPage = await this.admin.summarizeUsage({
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

@Controller('operator/ai')
@UseGuards(OperatorGuard)
export class OperatorAiController {
  constructor(@Inject(AiTokensAdminService) private readonly admin: AiTokensAdminService) {}

  /** Prices are platform-wide: no tenant is passed, and the route is the operator's alone. */
  @Get('prices')
  prices(
    @Query('modelPrefix') modelPrefix?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string
  ): Promise<AdminPage<PriceView>> {
    return this.admin.listPrices({
      includeScheduled: true,
      ...(modelPrefix === undefined ? {} : { modelPrefix }),
      ...pageOf(limit, cursor)
    })
  }
}

type TenantUsage = Awaited<ReturnType<TenantAiAdminController['usage']>>
type OperatorMember = 'rawCostNanoUsd' | 'surchargeNanoUsd' | 'cacheSavingsNanoUsd'

/** The tenant route never returns what is the operator's: neither the totals nor a group holds such a member. */
export const tenantUsageHoldsNoOperatorMember: [
  Extract<keyof TenantUsage['totals'], OperatorMember>,
  Extract<keyof TenantUsage['items'][number], OperatorMember>
] extends [never, never]
  ? true
  : never = true
