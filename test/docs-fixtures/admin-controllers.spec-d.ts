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

/** The guards below stand for the host's own; each one fills `request.auth` from the verified session. */
@Injectable()
class UserGuard implements CanActivate {
  canActivate(): boolean {
    return true
  }
}
@Injectable()
class TenantAdminGuard implements CanActivate {
  canActivate(): boolean {
    return true
  }
}
@Injectable()
class OperatorGuard implements CanActivate {
  canActivate(): boolean {
    return true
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
  usage(@Req() req: AuthedRequest, @Param('day') day: string): Promise<UsageSummaryPage> {
    const from = new Date(`${day}T00:00:00.000Z`)
    return this.admin.summarizeUsage({
      tenantId: req.auth.tenantId,
      from,
      to: new Date(from.getTime() + 24 * 3_600_000),
      groupBy: ['model']
    })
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
