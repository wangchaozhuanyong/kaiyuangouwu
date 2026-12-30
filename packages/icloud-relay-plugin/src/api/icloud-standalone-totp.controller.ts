import { Body, Controller, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { IcloudManagedTotpClient } from '../services/icloud-managed-totp.client';

const TOTP_QUERY_CODE_PATTERN = /^TOTP-[A-Za-z0-9_-]{24,48}$/;

/** Anonymous TOTP query-code lookup; raw Base32 secrets never traverse this endpoint. */
@Controller('standalone-totp')
export class IcloudStandaloneTotpController {
    constructor(private readonly client: IcloudManagedTotpClient) {}

    @Post('code')
    async code(@Body() body: unknown, @Req() req: Request, @Res() res: Response) {
        res.setHeader('Cache-Control', 'private, no-store, no-transform');
        const raw = (body as { queryCode?: unknown } | null)?.queryCode;
        const ip = req.ip || req.socket?.remoteAddress;
        const queryCode = typeof raw === 'string' ? raw.trim() : '';
        if (!ip || !TOTP_QUERY_CODE_PATTERN.test(queryCode)) {
            res.status(400).json({ success: false, message: '2FA 查询码格式无效，请检查后重试。' });
            return;
        }
        try {
            const result = await this.client.query(queryCode);
            res.status(200).json(result);
        } catch {
            res.status(503).json({ success: false, message: '2FA 查码服务暂时不可用，请稍后重试。' });
        }
    }
}
