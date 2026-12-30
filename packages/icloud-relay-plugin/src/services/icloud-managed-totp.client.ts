import { Inject, Injectable, Optional } from '@nestjs/common';

import { ICLOUD_RELAY_PLUGIN_OPTIONS } from '../constants';
import { IcloudRelayPluginOptions, PublicTotpQueryResult } from '../types';

const MAX_RESPONSE_BYTES = 16_384;
const TOTP_QUERY_CODE_PATTERN = /^TOTP-[A-Za-z0-9_-]{24,48}$/;

function retryAfterSeconds(value: string | null): number | undefined {
    if (!value?.trim()) return undefined;
    const raw = value.trim();
    const seconds = /^\d+$/.test(raw)
        ? Number(raw)
        : /^[A-Za-z]{3}, /.test(raw)
          ? Math.ceil((Date.parse(raw) - Date.now()) / 1000)
          : NaN;
    return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 2_147_483_647 ? seconds : undefined;
}

const unavailable = (): PublicTotpQueryResult => ({
    success: false,
    message: '2FA 查码服务暂时不可用，请稍后重试。',
});

/** Queries live 6-digit TOTP codes by revocable TOTP- query code. Raw Base32 secrets never leave the ID system. */
@Injectable()
export class IcloudManagedTotpClient {
    constructor(
        @Optional() @Inject(ICLOUD_RELAY_PLUGIN_OPTIONS) private readonly options?: IcloudRelayPluginOptions,
    ) {}

    get enabled(): boolean {
        return !!this.options?.managedTotpQueryUrl?.trim();
    }

    async query(rawCode: string): Promise<PublicTotpQueryResult> {
        const queryCode = typeof rawCode === 'string' ? rawCode.trim() : '';
        if (!TOTP_QUERY_CODE_PATTERN.test(queryCode)) {
            return { success: false, message: '2FA 查询码格式无效，请检查后重试。' };
        }
        try {
            const url = new URL(this.options?.managedTotpQueryUrl ?? '');
            if (
                url.protocol !== 'https:' ||
                url.username ||
                url.password ||
                url.search ||
                url.hash ||
                url.pathname !== '/api/public/totp/code'
            ) {
                return unavailable();
            }
            const response = await fetch(url, {
                method: 'POST',
                redirect: 'error',
                signal: AbortSignal.timeout(15_000),
                headers: {
                    'content-type': 'application/json',
                    accept: 'application/json',
                    'cache-control': 'no-store',
                },
                body: JSON.stringify({ queryCode }),
            });
            if (!response.ok) {
                const retryAfter =
                    response.status === 429
                        ? retryAfterSeconds(response.headers.get('retry-after'))
                        : undefined;
                await response.body?.cancel();
                return {
                    ...unavailable(),
                    ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
                    message:
                        response.status === 429
                            ? retryAfter !== undefined
                                ? `查询过于频繁，请 ${retryAfter} 秒后再试。`
                                : '查询过于频繁，请稍后重试。'
                            : response.status === 400
                              ? '2FA 查询码无效、已停用或已过期，请核对后重试。'
                              : unavailable().message,
                };
            }
            if (!response.headers.get('content-type')?.includes('application/json') || !response.body) {
                await response.body?.cancel();
                return unavailable();
            }
            const reader = response.body.getReader();
            const chunks: Uint8Array[] = [];
            let bytes = 0;
            try {
                for (;;) {
                    const next = await reader.read();
                    if (next.done) break;
                    bytes += next.value.byteLength;
                    if (bytes > MAX_RESPONSE_BYTES) {
                        await reader.cancel();
                        return unavailable();
                    }
                    chunks.push(next.value);
                }
            } finally {
                reader.releaseLock();
            }
            const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                success?: unknown;
                data?: Record<string, unknown>;
            };
            const data = envelope.data;
            if (
                envelope.success !== true ||
                !data ||
                typeof data.code !== 'string' ||
                !/^\d{6,8}$/.test(data.code) ||
                typeof data.label !== 'string' ||
                data.label.length > 160 ||
                typeof data.period !== 'number' ||
                data.period !== 30 ||
                typeof data.remainingSeconds !== 'number' ||
                data.remainingSeconds < 1 ||
                data.remainingSeconds > 30 ||
                typeof data.expiresAt !== 'string' ||
                !Number.isFinite(Date.parse(data.expiresAt))
            ) {
                return unavailable();
            }
            const codeExpiresAt =
                typeof data.codeExpiresAt === 'string' && Number.isFinite(Date.parse(data.codeExpiresAt))
                    ? data.codeExpiresAt
                    : undefined;
            return {
                success: true,
                data: {
                    label: data.label,
                    code: data.code,
                    period: data.period,
                    remainingSeconds: Math.trunc(data.remainingSeconds),
                    expiresAt: data.expiresAt,
                    ...(codeExpiresAt ? { codeExpiresAt } : {}),
                },
            };
        } catch {
            return unavailable();
        }
    }
}
