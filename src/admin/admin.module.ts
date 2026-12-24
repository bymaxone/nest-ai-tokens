/**
 * @fileoverview The admin module: read-only views and validated actions over a running `BymaxAiTokensModule`. It must be imported next to that module, which
 * is global, and it validates its own options at boot.
 * @layer admin
 */

import { type DynamicModule, Module, type Provider } from '@nestjs/common'
import { BYMAX_AI_TOKENS_OPTIONS } from '@bymax-one/nest-ai-tokens'
import type { ResolvedAiTokensOptions } from '@bymax-one/nest-ai-tokens'
import { resolveAdminOptions } from './admin-options'
import type { AiTokensAdminOptions } from './admin-options'
import { BYMAX_AI_TOKENS_ADMIN_OPTIONS } from './admin.constants'
import { AiTokensAdminActionsService } from './actions/admin-actions.service'
import { AiTokensAdminService } from './admin.service'

/** Options of the admin module: the read options, and where the module is visible. */
export interface AiTokensAdminModuleOptions extends AiTokensAdminOptions {
  /** Make the service injectable everywhere. Default `false`. */
  isGlobal?: boolean | undefined
}

/** Options of `forRootAsync`: a factory returning {@link AiTokensAdminModuleOptions}. */
export interface AiTokensAdminModuleAsyncOptions {
  /** Modules whose providers `useFactory` injects. */
  imports?: NonNullable<DynamicModule['imports']>
  /** Providers `useFactory` receives, in order. */
  inject?: readonly (string | symbol | (new (...args: never[]) => unknown))[]
  /** Returns the options, once or after awaiting. */
  useFactory(...args: never[]): AiTokensAdminModuleOptions | Promise<AiTokensAdminModuleOptions>
  /** Make the service injectable everywhere. Default `false`. */
  isGlobal?: boolean | undefined
}

/** The read options without the module-level flag, resolved against the module's own export bound. */
function resolve(
  given: AiTokensAdminModuleOptions | undefined,
  main: ResolvedAiTokensOptions
): ReturnType<typeof resolveAdminOptions> {
  return resolveAdminOptions(given, main.reporting.maxExportRows, ['isGlobal'])
}

/** The service and its resolved options. */
function coreProviders(options: Provider): Provider[] {
  return [options, AiTokensAdminService, AiTokensAdminActionsService]
}

/** Admin views over the metering module (`AiTokensAdminService`, read-only) and its validated actions (`AiTokensAdminActionsService`). */
@Module({})
export class BymaxAiTokensAdminModule {
  /**
   * Configure the module with literal options.
   *
   * @param options The read options and `isGlobal`.
   * @returns The dynamic module.
   */
  static forRoot(options?: AiTokensAdminModuleOptions): DynamicModule {
    return {
      module: BymaxAiTokensAdminModule,
      ...(options?.isGlobal === true ? { global: true } : {}),
      providers: coreProviders({
        provide: BYMAX_AI_TOKENS_ADMIN_OPTIONS,
        useFactory: (main: ResolvedAiTokensOptions) => resolve(options, main),
        inject: [BYMAX_AI_TOKENS_OPTIONS]
      }),
      exports: [AiTokensAdminService, AiTokensAdminActionsService]
    }
  }

  /**
   * Configure the module from injected dependencies.
   *
   * @param async The factory and what it injects.
   * @returns The dynamic module.
   */
  static forRootAsync(async: AiTokensAdminModuleAsyncOptions): DynamicModule {
    return {
      module: BymaxAiTokensAdminModule,
      ...(async.isGlobal === true ? { global: true } : {}),
      imports: [...(async.imports ?? [])],
      providers: coreProviders({
        provide: BYMAX_AI_TOKENS_ADMIN_OPTIONS,
        useFactory: async (main: ResolvedAiTokensOptions, ...args: never[]) =>
          resolve(await async.useFactory(...args), main),
        inject: [BYMAX_AI_TOKENS_OPTIONS, ...(async.inject ?? [])]
      }),
      exports: [AiTokensAdminService, AiTokensAdminActionsService]
    }
  }
}
