import { createRequestSignal, SHOP_API_QUERY_TIMEOUT_MS } from './helpers';

export const TOTP_QUERY_CODE_PATTERN = /^TOTP-[A-Za-z0-9_-]{24,48}$/;

export interface StandaloneTotpQueryResult {
    success: boolean;
    message?: string;
    retryAfterSeconds?: number;
    data?: {
        label: string;
        code: string;
        period: number;
        remainingSeconds: number;
        expiresAt: string;
        codeExpiresAt?: string;
    };
}

export function isTotpQueryCode(value: string): boolean {
    return TOTP_QUERY_CODE_PATTERN.test(value.trim());
}

/** Anonymous same-origin query-code lookup; raw Base32 secrets are never sent to the network. */
export const standaloneTotpQueryApi = {
    async queryCode(rawCode: string, signal?: AbortSignal): Promise<StandaloneTotpQueryResult> {
        const queryCode = rawCode.trim();
        if (!isTotpQueryCode(queryCode)) {
            return { success: false, message: '2FA 查询码格式无效，请检查后重试。' };
        }
        const request = createRequestSignal(signal, SHOP_API_QUERY_TIMEOUT_MS);
        try {
            const response = await fetch('/api/totp/code', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ queryCode }),
                signal: request.signal,
                credentials: 'omit',
                cache: 'no-store',
                redirect: 'error',
                referrerPolicy: 'no-referrer',
            });
            const body = (await response.json().catch(() => null)) as StandaloneTotpQueryResult | null;
            if (!response.ok || !body || typeof body.success !== 'boolean') {
                return {
                    success: false,
                    message: body?.message || '2FA 查码服务暂时不可用，请稍后重试。',
                };
            }
            return body;
        } finally {
            request.cleanup();
        }
    },
};
