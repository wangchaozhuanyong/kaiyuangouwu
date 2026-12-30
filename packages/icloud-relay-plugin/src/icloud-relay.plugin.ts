import { PluginCommonModule, VendurePlugin } from '@vendure/core';

import { adminApiExtensions, shopApiExtensions } from './api/api-extensions';
import { IcloudAdminResolver } from './api/icloud-admin.resolver';
import { IcloudMailStreamController } from './api/icloud-mail-stream.controller';
import { IcloudPortalController } from './api/icloud-portal.controller';
import { IcloudPublicResolver } from './api/icloud-public.resolver';
import { IcloudStandaloneQueryController } from './api/icloud-standalone-query.controller';
import { IcloudStandaloneTotpController } from './api/icloud-standalone-totp.controller';
import { ICLOUD_RELAY_PLUGIN_OPTIONS, manageIcloudRelayPermission } from './constants';
import { IcloudMailOutbox } from './entities/icloud-mail-outbox.entity';
import { IcloudPrimaryAccount } from './entities/icloud-primary-account.entity';
import { IcloudQueryAuditLog } from './entities/icloud-query-audit-log.entity';
import { IcloudReceivedMail } from './entities/icloud-received-mail.entity';
import { IcloudVirtualEmail } from './entities/icloud-virtual-email.entity';
import { IcloudJobService } from './jobs/icloud-job.service';
import { IcloudAccessCodeService } from './services/icloud-access-code.service';
import { IcloudAdminService } from './services/icloud-admin.service';
import { IcloudArrivalSampleService } from './services/icloud-arrival-sample.service';
import { IcloudCipherService } from './services/icloud-cipher.service';
import { IcloudIdleService } from './services/icloud-idle.service';
import { IcloudImapSyncService } from './services/icloud-imap-sync.service';
import { IcloudMailEventsService } from './services/icloud-mail-events.service';
import { IcloudMailHealthService } from './services/icloud-mail-health.service';
import { IcloudMailHistoryService } from './services/icloud-mail-history.service';
import { IcloudMailSanitizerService } from './services/icloud-mail-sanitizer.service';
import { IcloudManagedMailboxClient } from './services/icloud-managed-mailbox.client';
import { IcloudManagedTotpClient } from './services/icloud-managed-totp.client';
import { IcloudOtpExtractorService } from './services/icloud-otp-extractor.service';
import { IcloudPublicQueryService } from './services/icloud-public-query.service';
import { IcloudStorefrontEventsService } from './services/icloud-storefront-events.service';
import { IcloudUnifiedQueryService } from './services/icloud-unified-query.service';
import { IcloudRelayPluginOptions } from './types';

/**
 * @description
 * iCloud 隐藏邮箱智能分发与客户查询插件
 *
 * 核心功能：
 * 1. 管理后台录入 iCloud 主邮箱（Apple ID + App 专用密码）
 * 2. 绑定虚拟邮箱（Hide My Email 地址）到主邮箱
 * 3. 自动通过 IMAP 同步主邮箱收件箱，智能解析邮件头多级匹配分发到虚拟邮箱
 * 4. 为每个虚拟邮箱/主邮箱生成独立查询码，支持自动轮转/手动重置
 * 5. 客户通过公开查询接口凭查询码查看对应邮件（含智能验证码高亮提取）
 * 6. 访问 /mail-query 即可进入买家查件端 H5 页面
 *
 * @example
 * ```ts
 * import { IcloudRelayPlugin } from '@vendure/icloud-relay-plugin';
 *
 * export const config: VendureConfig = {
 *   plugins: [
 *     IcloudRelayPlugin.init({
 *       encryptionKey: process.env.ICLOUD_ENCRYPTION_KEY,
 *       realtimeEnabled: true,
 *       mailWebhookUrl: process.env.ICLOUD_MAIL_WEBHOOK_URL,
 *       mailWebhookSecret: process.env.ICLOUD_MAIL_WEBHOOK_SECRET,
 *       retentionDays: 30,
 *     }),
 *   ],
 * };
 * ```
 */
@VendurePlugin({
    imports: [PluginCommonModule],
    entities: [
        IcloudPrimaryAccount,
        IcloudVirtualEmail,
        IcloudReceivedMail,
        IcloudQueryAuditLog,
        IcloudMailOutbox,
    ],
    controllers: [
        IcloudPortalController,
        IcloudMailStreamController,
        IcloudStandaloneQueryController,
        IcloudStandaloneTotpController,
    ],
    providers: [
        { provide: ICLOUD_RELAY_PLUGIN_OPTIONS, useFactory: () => IcloudRelayPlugin.options },
        IcloudCipherService,
        IcloudAccessCodeService,
        IcloudOtpExtractorService,
        IcloudMailSanitizerService,
        IcloudImapSyncService,
        IcloudMailHistoryService,
        IcloudMailHealthService,
        IcloudArrivalSampleService,
        IcloudAdminService,
        IcloudPublicQueryService,
        IcloudManagedMailboxClient,
        IcloudManagedTotpClient,
        IcloudUnifiedQueryService,
        IcloudJobService,
        IcloudMailEventsService,
        IcloudStorefrontEventsService,
        IcloudIdleService,
    ],
    adminApiExtensions: {
        schema: adminApiExtensions,
        resolvers: [IcloudAdminResolver],
    },
    shopApiExtensions: {
        schema: shopApiExtensions,
        resolvers: [IcloudPublicResolver],
    },
    configuration: config => {
        if (!config.authOptions.customPermissions.includes(manageIcloudRelayPermission)) {
            config.authOptions.customPermissions.push(manageIcloudRelayPermission);
        }
        // MySQL TEXT is limited to 64 KB. Keep portable entity definitions while
        // matching the lossless production migration for both mail body formats.
        const bodyType = ['mysql', 'mariadb'].includes(config.dbConnectionOptions.type) ? 'longtext' : 'text';
        config.entityOptions.metadataModifiers ??= [];
        config.entityOptions.metadataModifiers.push(metadata => {
            for (const column of metadata.columns) {
                if (
                    column.target === IcloudReceivedMail &&
                    ['bodyHtml', 'bodyText'].includes(column.propertyName)
                ) {
                    column.options.type = bodyType;
                }
            }
        });
        return config;
    },
    compatibility: '^3.7.0',
})
export class IcloudRelayPlugin {
    static options: IcloudRelayPluginOptions = {};

    static init(options: IcloudRelayPluginOptions): typeof IcloudRelayPlugin {
        this.options = options;
        return IcloudRelayPlugin;
    }
}
