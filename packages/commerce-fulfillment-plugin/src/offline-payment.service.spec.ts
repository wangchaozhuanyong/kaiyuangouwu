import { OrderService, Payment } from '@vendure/core';
import { verifyOfflinePaymentProof } from '@vendure/store-management-plugin';
import { describe, expect, it, vi } from 'vitest';

import { offlineReceiptMatches } from './offline-manual-payment';
import { OfflinePaymentService } from './offline-payment.service';

describe('OfflinePaymentService.confirm simplified receipt flow', () => {
    it('confirms a pending manual payment without transactionId, evidenceReference, receivedAt, or note', async () => {
        const payment = new Payment({
            id: '42',
            amount: 14500,
            state: 'PendingManual',
            method: 'offline-manual',
            metadata: { offlineManual: { kind: 'OFFLINE_MANUAL' } } as any,
        });
        const order = {
            id: '69',
            salesChannelId: '1',
            currencyCode: 'CNY',
            state: 'AwaitingManualPayment',
            active: false,
            orderPlacedAt: new Date('2026-11-30T07:00:00Z'),
            totalWithTax: 14500,
            payments: [payment],
        };
        payment.order = order as any;

        const savePayment = vi.fn(entity => Promise.resolve(entity));
        const queryBuilder = {
            innerJoin: vi.fn(),
            where: vi.fn(),
            andWhere: vi.fn(),
            update: vi.fn(),
            set: vi.fn(),
            execute: vi.fn().mockResolvedValue(undefined),
            getMany: vi.fn().mockResolvedValue([]),
        };
        for (const fn of ['innerJoin', 'where', 'andWhere', 'update', 'set'] as const) {
            queryBuilder[fn].mockReturnValue(queryBuilder);
        }

        const connection = {
            getRepository: vi.fn((_ctx: unknown, entity: unknown) => {
                if (entity === Payment) {
                    return {
                        findOne: vi.fn().mockResolvedValue(payment),
                        findOneOrFail: vi.fn().mockResolvedValue(payment),
                        save: savePayment,
                        createQueryBuilder: vi.fn(() => queryBuilder),
                    };
                }
                return { createQueryBuilder: vi.fn(() => queryBuilder) };
            }),
        };
        const settlePayment = vi.fn().mockImplementation(() => {
            payment.state = 'Settled';
            return Promise.resolve(payment);
        });
        const addNoteToOrder = vi.fn().mockResolvedValue(undefined);
        const orders = {
            withOrderMutationTransaction: vi.fn((txCtx, work) => work(txCtx)),
            lockOrderForRefund: vi.fn().mockResolvedValue(undefined),
            findOne: vi.fn().mockResolvedValue(order),
            settlePayment,
            addNoteToOrder,
        } as unknown as OrderService;
        const resources = { prepareManualReceiptResources: vi.fn().mockResolvedValue(undefined) };

        const service = new OfflinePaymentService(connection as any, orders, resources as any, {} as any);
        const ctx = {
            apiType: 'admin',
            activeUserId: 'admin-1',
            channelId: '1',
            userHasPermissions: vi.fn().mockReturnValue(true),
        } as any;

        const result = await service.confirm(ctx, {
            paymentId: '42',
            expectedAmount: 14500,
            idempotencyKey: 'confirm-only-42',
        });

        expect(result.state).toBe('Settled');
        expect(savePayment).toHaveBeenCalledTimes(1);
        expect(settlePayment).toHaveBeenCalledTimes(1);
        expect(payment.transactionId).toBe('');
        const proof = verifyOfflinePaymentProof(payment.metadata?.offlineManual?.receiptProof);
        expect(proof).toMatchObject({
            channelId: '1',
            orderId: '69',
            paymentId: '42',
            amount: 14500,
            transactionId: '',
            evidenceReference: '',
            idempotencyKey: 'confirm-only-42',
        });
        expect(Number.isSafeInteger(proof?.receivedAt)).toBe(true);
        expect(offlineReceiptMatches(ctx, order as any, payment)).toBe(true);
        expect(addNoteToOrder).toHaveBeenCalledWith(
            ctx,
            expect.objectContaining({
                id: '69',
                note: expect.stringContaining('客服核实已收款'),
                isPublic: false,
            }),
        );
    });
});
