/**
 * @fileoverview The `./admin` subpath: read-only views over the metering library for an administration screen. It imports the main entry
 * by its published name and adds no runtime dependency.
 * @layer admin
 */

export { BymaxAiTokensAdminModule } from './admin.module'
export type { AiTokensAdminModuleOptions, AiTokensAdminModuleAsyncOptions } from './admin.module'
export { AiTokensAdminService } from './admin.service'
export { BYMAX_AI_TOKENS_ADMIN_OPTIONS } from './admin.constants'
export type { AiTokensAdminOptions, ResolvedAdminOptions } from './admin-options'
export type * from './admin-config.types'
export type * from './admin-views.types'
