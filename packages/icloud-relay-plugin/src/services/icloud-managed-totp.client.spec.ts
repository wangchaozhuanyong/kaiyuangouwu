import { afterEach, describe, expect, it, vi } from 'vitest';

import { IcloudManagedTotpClient } from './icloud-managed-totp.client';

const endpoint = 'https://id.example.invalid/api/public/totp/code';
const validCode = 'TOTP-AbCdEfGhJkMnPqRsTuVwXyZ01234';

const client = (url = endpoint) => new IcloudManagedTotpClient({ managedTotpQueryUrl: url });

afterEach(() => vi.unstubAllGlobals());

describe('managed TOTP query-code client', () => {
    it('queries live TOTP codes without forwarding raw Base32 secrets', async () => {
        const request = vi.fn().mockResolvedValue(
            Response.json({
                success: true,
                data: {
                    label: 'cl***@example.invalid',
                    code: '482913',
                    period: 30,
                    remainingSeconds: 18,
                    expiresAt: '2026-12-30T10:00:30.000Z',
                },
            }),
        );
        vi.stubGlobal('fetch', request);

        const result = await client().query(validCode);
        expect(result).toEqual({
            success: true,
            data: {
                label: 'cl***@example.invalid',
                code: '482913',
                period: 30,
                remainingSeconds: 18,
                expiresAt: '2026-12-30T10:00:30.000Z',
            },
        });
        const init = request.mock.calls[0][1] as RequestInit;
        expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
        if (typeof init.body !== 'string') throw new Error('Expected a JSON request body');
        expect(JSON.parse(init.body)).toEqual({ queryCode: validCode });
    });

    it('rejects raw Base32 secrets and malformed query codes before any network request', async () => {
        const request = vi.fn();
        vi.stubGlobal('fetch', request);
        for (const bad of ['JBSWY3DPEHPK3PXP', 'TOTP-short', 'MBX-' + 'A'.repeat(30), '']) {
            const result = await client().query(bad);
            expect(result.success).toBe(false);
        }
        expect(request).not.toHaveBeenCalled();
    });

    it('rejects non-HTTPS or unexpected endpoint paths', async () => {
        const request = vi.fn();
        vi.stubGlobal('fetch', request);
        for (const badUrl of [
            'http://id.example.invalid/api/public/totp/code',
            'https://id.example.invalid/api/public/mailbox/query',
            'https://id.example.invalid/api/public/totp/code?extra=1',
        ]) {
            const result = await client(badUrl).query(validCode);
            expect(result.success).toBe(false);
        }
        expect(request).not.toHaveBeenCalled();
    });

    it.each([400, 429, 500])('handles upstream %s without leaking upstream error bodies', async status => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('internal-secret-error', { status })));
        const result = await client().query(validCode);
        expect(result.success).toBe(false);
        expect(result.message).not.toContain('internal-secret-error');
    });
});
