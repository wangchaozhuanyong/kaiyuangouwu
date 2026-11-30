import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouter } from '@tanstack/react-router';
import {
    ArrowLeft,
    Check,
    CircleAlert,
    CircleCheck,
    Clock,
    Copy,
    Gift,
    House,
    MessageCircle,
    Package,
    WalletCards,
} from 'lucide-react';
import { FormEvent, useEffect, useRef, useState } from 'react';

import { ShopApi } from './api';
import { ShopApiError } from './api/helpers';
import { DigitalReceiptPanel, orderHasDigitalDelivery } from './digital-receipt-panel';
import { languageCodeFor } from './i18n';
import { offlineLoadError } from './loading-state';
import { formatDisplayMoney } from './money-display';
import { OrderAdditionalPaymentPanel } from './order-additional-payment-panel';
import { formatUsdtPaymentAmount, isSettledTestOrder, usdtPaymentReceipt } from './order-payment-display';
import { orderStatusRefreshInterval } from './order-refresh';
import { isPaymentCompletedOrderState, isTestPaymentMethod, paymentAvailability } from './payment-readiness';
import { PUBLIC_QUERY_GC_TIME, ROUTE_QUERY_STALE_TIME, storefrontQueryKeys } from './query-client';
import { preloadStorefrontRouteComponent } from './route-component-preload';
import { PageSkeleton } from './route-loading';
import { ShopApiGraphQlError } from './shop-api-errors';
import { storefrontErrorCode, storefrontErrorMessage } from './storefront-errors';
import { returnToStorefrontRoute } from './storefront-navigation-history';
import { routeNavigateOptions } from './storefront-router';
import { customerOrderStateLabel } from './storefront-ui/order-ui';
import { EmptyState, InlineError, SubHeader, Subpage } from './storefront-ui/page-shell';
import './styles/checkout-payment-surfaces.css';
import './styles/order-aftercare.css';
import { TaxSummaryRows } from './tax-summary';
import {
    ActiveCustomer,
    MarketConfig,
    Order,
    StorefrontCart,
    StorefrontLanguage,
    StorefrontPaymentAttemptInput,
    StorefrontUsdtCheckoutQuote,
} from './types';

type PaymentRoute = { name: 'cart' | 'home' | 'orders' | 'support'; tab?: 'shipping' | 'pending' };
const referralCurrencyBadgeClassName =
    'payment-balance-currency grid min-h-11 place-items-center px-3 type-body weight-bold';

type PaymentAttempt = {
    requestId?: string;
    scope: string;
    orderId: string;
    orderCode: string;
    currencyCode: string;
    token?: string;
    kind: 'payment' | 'balance';
    method: string;
    amount: number;
    balanceBefore: number;
    paymentIds: string[];
    acknowledged?: boolean;
};
type PaymentAttemptMarker = Omit<PaymentAttempt, 'token' | 'acknowledged'>;

function paymentAttemptInput(attempt: PaymentAttempt): StorefrontPaymentAttemptInput {
    if (!attempt.requestId) throw new Error('Missing payment request identifier');
    return {
        requestId: attempt.requestId,
        orderId: attempt.orderId,
        kind: attempt.kind,
        method: attempt.method,
        currencyCode: attempt.currencyCode,
        amount: attempt.amount,
    };
}

class PaymentAttemptStorageError extends Error {}

function paymentMarkerKey(marketScope: string, customerId: string): string {
    return `vendure-storefront:payment-attempt:v1:${JSON.stringify([marketScope, customerId])}`;
}

function readPaymentMarkers(marketScope: string, customerId: string): PaymentAttemptMarker[] {
    if (typeof sessionStorage === 'undefined') return [];
    try {
        const stored: unknown = JSON.parse(
            sessionStorage.getItem(paymentMarkerKey(marketScope, customerId)) ?? '[]',
        );
        if (!Array.isArray(stored)) return [];
        return stored
            .filter((value): value is PaymentAttemptMarker => {
                if (!value || typeof value !== 'object') return false;
                const marker = value as Partial<PaymentAttemptMarker>;
                return (
                    typeof marker.orderId === 'string' &&
                    (marker.requestId === undefined || /^[a-zA-Z0-9_-]{16,80}$/.test(marker.requestId)) &&
                    marker.orderId.length > 0 &&
                    typeof marker.orderCode === 'string' &&
                    marker.orderCode.length > 0 &&
                    typeof marker.currencyCode === 'string' &&
                    marker.scope === JSON.stringify([marketScope, customerId, marker.orderId]) &&
                    (marker.kind === 'payment' || marker.kind === 'balance') &&
                    typeof marker.method === 'string' &&
                    Number.isSafeInteger(marker.amount) &&
                    (marker.amount ?? -1) >= 0 &&
                    Number.isSafeInteger(marker.balanceBefore) &&
                    (marker.balanceBefore ?? -1) >= 0 &&
                    Array.isArray(marker.paymentIds) &&
                    marker.paymentIds.every(id => typeof id === 'string')
                );
            })
            .map(marker => ({
                // Explicit fields prevent a stored token or unrelated data from entering this recovery path.
                scope: marker.scope,
                requestId: marker.requestId,
                orderId: marker.orderId,
                orderCode: marker.orderCode,
                currencyCode: marker.currencyCode,
                kind: marker.kind,
                method: marker.method,
                amount: marker.amount,
                balanceBefore: marker.balanceBefore,
                paymentIds: marker.paymentIds,
            }));
    } catch {
        return [];
    }
}

function savePaymentMarker(marketScope: string, customerId: string, attempt: PaymentAttempt): void {
    const marker: PaymentAttemptMarker = {
        requestId: attempt.requestId,
        scope: attempt.scope,
        orderId: attempt.orderId,
        orderCode: attempt.orderCode,
        currencyCode: attempt.currencyCode,
        kind: attempt.kind,
        method: attempt.method,
        amount: attempt.amount,
        balanceBefore: attempt.balanceBefore,
        paymentIds: attempt.paymentIds,
    };
    try {
        const markers = readPaymentMarkers(marketScope, customerId).filter(
            value => value.orderId !== attempt.orderId,
        );
        sessionStorage.setItem(
            paymentMarkerKey(marketScope, customerId),
            JSON.stringify([...markers, marker]),
        );
    } catch {
        throw new PaymentAttemptStorageError();
    }
}

function removePaymentMarker(marketScope: string, customerId: string, attempt: PaymentAttempt): void {
    try {
        const key = paymentMarkerKey(marketScope, customerId);
        const markers = readPaymentMarkers(marketScope, customerId).filter(
            value => value.orderId !== attempt.orderId,
        );
        if (markers.length) sessionStorage.setItem(key, JSON.stringify(markers));
        else sessionStorage.removeItem(key);
    } catch {
        // A stale marker only requires another read; it never authorizes another payment.
    }
}

function paymentDefinitelyRejected(error: unknown): boolean {
    if (error instanceof ShopApiGraphQlError) return error.requestNotExecuted;
    return (
        error instanceof ShopApiError &&
        [
            'PAYMENT_DECLINED_ERROR',
            'INELIGIBLE_PAYMENT_METHOD_ERROR',
            'COUPON_REMOVED_DURING_CHECKOUT_ERROR',
            'INSUFFICIENT_STOCK_ERROR',
        ].includes(error.errorCode)
    );
}

export function PaymentPage({
    api,
    cart,
    order,
    customer,
    market,
    displayCurrencyCode,
    locale,
    language,
    onCancel,
    onComplete,
    onOrderChange,
}: {
    api: ShopApi;
    cart: StorefrontCart | null;
    order: Order | null;
    customer: ActiveCustomer | null;
    market: MarketConfig;
    displayCurrencyCode: string;
    locale: string;
    language: StorefrontLanguage;
    onCancel: (order: Order) => void;
    onComplete: (order: Order, confirmationToken: string) => Promise<void>;
    onOrderChange: (order: Order) => void;
}) {
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const navigateTo = (route: PaymentRoute) => void navigate(routeNavigateOptions(route) as never);
    const router = useRouter();
    const isZh = language === 'zh';
    const [selectedMethod, setSelectedMethod] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [paymentError, setPaymentError] = useState('');
    const [referralAmount, setReferralAmount] = useState('');
    const [applyingReferral, setApplyingReferral] = useState(false);
    const [copiedUsdtAddress, setCopiedUsdtAddress] = useState(false);
    const [recoveredReceipt, setRecoveredReceipt] = useState<{ ownerScope: string; order: Order } | null>(
        null,
    );
    const ownerScope = JSON.stringify([market.code, customer?.id ?? '']);
    const cachedAttempts = queryClient
        .getQueriesData<PaymentAttempt>({ queryKey: ['storefront'] })
        .flatMap(([key, value]) =>
            key.includes('payment-attempt') &&
            value &&
            value.scope === JSON.stringify([market.code, customer?.id ?? '', value.orderId])
                ? [value]
                : [],
        );
    const markerAttempts = readPaymentMarkers(market.code, customer?.id ?? '');
    const allAttempts = [
        ...markerAttempts.filter(
            marker => !cachedAttempts.some(attempt => attempt.orderId === marker.orderId),
        ),
        ...cachedAttempts,
    ];
    const restoredAttempt =
        allAttempts.find(attempt => attempt.orderId === order?.id) ??
        (!order ? (allAttempts[allAttempts.length - 1] ?? null) : null);
    const recoveredOrder =
        recoveredReceipt?.ownerScope === ownerScope && (!order || recoveredReceipt.order.id === order.id)
            ? recoveredReceipt.order
            : null;
    const paymentScope = JSON.stringify([
        market.code,
        customer?.id ?? '',
        order?.id ?? restoredAttempt?.orderId ?? '',
    ]);
    const paymentQueryScope = storefrontQueryKeys.customerScope(
        storefrontQueryKeys.market(market),
        languageCodeFor(language),
        customer?.id ?? '',
    );
    const attemptQueryKey = [
        ...paymentQueryScope,
        'payment-attempt',
        order?.id ?? restoredAttempt?.orderId ?? '',
    ];
    // Keep an unresolved attempt in the existing private cache when this route is left and revisited.
    // It is never persisted with public data and is removed by the existing authentication reset.
    const attemptRef = useRef<PaymentAttempt | null>(restoredAttempt);
    const [pendingAttempt, setPendingAttempt] = useState(attemptRef.current);
    const scopeRef = useRef(paymentScope);
    const mountedRef = useRef(true);
    const submissionLock = useRef<{ scope: string; busy: boolean }>({ scope: paymentScope, busy: false });
    if (scopeRef.current !== paymentScope) {
        scopeRef.current = paymentScope;
        attemptRef.current = restoredAttempt;
        submissionLock.current = { scope: paymentScope, busy: false };
    }
    const paymentOutcomePending = Boolean(
        attemptRef.current?.scope === paymentScope || pendingAttempt?.scope === paymentScope,
    );
    const usdtCompletionLock = useRef(false);
    const confirmationTokenRef = useRef('');
    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);
    useEffect(() => {
        setPendingAttempt(attemptRef.current);
        confirmationTokenRef.current = attemptRef.current?.token ?? '';
        usdtCompletionLock.current = false;
        setSubmitting(false);
        setApplyingReferral(false);
        setPaymentError('');
    }, [paymentScope]);
    const paymentCurrencyCode = order?.customFields.paymentCurrencyCode || displayCurrencyCode;
    const isPending = cart?.state === 'PAYMENT_PENDING' && order?.state === 'ArrangingPayment';
    const methodsQuery = useQuery({
        queryKey: storefrontQueryKeys.paymentMethods(
            storefrontQueryKeys.market(market),
            languageCodeFor(language),
            order?.id ?? '',
            paymentCurrencyCode,
            customer?.id ?? '',
        ),
        queryFn: ({ signal }) => api.eligiblePaymentMethods(signal),
        enabled: isPending,
        staleTime: ROUTE_QUERY_STALE_TIME,
        gcTime: PUBLIC_QUERY_GC_TIME,
    });
    const referralProgramQuery = useQuery({
        queryKey: storefrontQueryKeys.referralProgram(
            storefrontQueryKeys.market(market),
            languageCodeFor(language),
        ),
        queryFn: ({ signal }) => api.referralProgram(signal),
        enabled: Boolean(customer && isPending),
        staleTime: ROUTE_QUERY_STALE_TIME,
        gcTime: PUBLIC_QUERY_GC_TIME,
    });
    const referralOverviewQuery = useQuery({
        queryKey: storefrontQueryKeys.customerReferral(
            storefrontQueryKeys.market(market),
            languageCodeFor(language),
            customer?.id ?? '',
        ),
        queryFn: ({ signal }) => api.myReferralOverview(signal),
        enabled: Boolean(customer && isPending && referralProgramQuery.data?.enabled),
        staleTime: 0,
        gcTime: PUBLIC_QUERY_GC_TIME,
    });
    const coveredPayments =
        order?.payments?.filter(payment => payment.state === 'Settled' || payment.state === 'Authorized') ??
        [];
    const appliedReferralAmount = coveredPayments
        .filter(payment => payment.method === 'referral-balance')
        .reduce((total, payment) => total + payment.amount, 0);
    const otherCoveredAmount = coveredPayments
        .filter(payment => payment.method !== 'referral-balance')
        .reduce((total, payment) => total + payment.amount, 0);
    const referralWallet = referralOverviewQuery.data?.wallets.find(
        wallet => wallet.currencyCode === order?.currencyCode,
    );
    const outstandingAmount = Math.max(
        0,
        (order?.totalWithTax ?? 0) - appliedReferralAmount - otherCoveredAmount,
    );
    const maximumReferralAmount = Math.min(referralWallet?.availableBalance ?? 0, outstandingAmount);
    const canUseReferral =
        paymentCurrencyCode !== 'USDT' &&
        referralProgramQuery.data?.enabled === true &&
        referralProgramQuery.data.allowBalanceSpend &&
        maximumReferralAmount > 0 &&
        appliedReferralAmount === 0;
    const isUsdtPayment = paymentCurrencyCode === 'USDT';
    const usdtQuoteQuery = useQuery({
        queryKey: [...paymentQueryScope, 'usdt-checkout-quote', order?.id ?? '', outstandingAmount],
        queryFn: ({ signal }) => api.createUsdtCheckoutQuote(signal),
        enabled: isUsdtPayment && isPending && !paymentOutcomePending && outstandingAmount > 0,
        staleTime: 30_000,
        refetchInterval: 60_000,
    });
    const usdtConfirmationTokenQuery = useQuery({
        queryKey: [...paymentQueryScope, 'usdt-order-confirmation-token', order?.id ?? ''],
        queryFn: ({ signal }) => api.createOrderConfirmationToken(signal),
        enabled: Boolean(isUsdtPayment && isPending && !paymentOutcomePending && usdtQuoteQuery.data),
        staleTime: Number.POSITIVE_INFINITY,
        retry: false,
    });
    const usdtPaidOrderQuery = useQuery({
        queryKey: [
            ...paymentQueryScope,
            'usdt-paid-order',
            order?.id ?? '',
            usdtConfirmationTokenQuery.data?.token ?? '',
        ],
        queryFn: ({ signal }) =>
            api.orderByConfirmationToken(usdtConfirmationTokenQuery.data?.token ?? '', signal),
        enabled: Boolean(isUsdtPayment && isPending && usdtConfirmationTokenQuery.data?.token),
        staleTime: 0,
        refetchInterval: 5_000,
    });
    const currencyMethods = (methodsQuery.data ?? []).filter(method =>
        isUsdtPayment ? method.code === 'usdt-trc20' : method.code !== 'usdt-trc20',
    );
    const availability = paymentAvailability(isPending ? currencyMethods : [], {
        allowTestMethods: import.meta.env.DEV,
    });
    const methods = availability.methods;
    const isTestMode = methods.some(method => method.code === selectedMethod && isTestPaymentMethod(method));
    const isOfflineManual = methods.some(
        method => method.code === selectedMethod && method.kind === 'OFFLINE_MANUAL',
    );
    const loading = isPending && methodsQuery.isLoading;
    const methodLoadError =
        methodsQuery.isPaused && methodsQuery.data === undefined
            ? offlineLoadError(language)
            : methodsQuery.error instanceof Error
              ? storefrontErrorMessage(methodsQuery.error, language)
              : methodsQuery.error
                ? isZh
                    ? '支付方式加载失败'
                    : 'Could not load payment methods'
                : '';
    const usdtTokenError =
        usdtConfirmationTokenQuery.isPaused && !usdtConfirmationTokenQuery.data
            ? offlineLoadError(language)
            : usdtConfirmationTokenQuery.error
              ? isZh
                  ? '到账查询准备失败，请重试。已有报价和付款不会重新提交。'
                  : 'Payment tracking could not be prepared. Retry without submitting another payment.'
              : '';

    useEffect(() => {
        if (!isPending) {
            setSelectedMethod('');
            return;
        }
        setSelectedMethod(current => {
            if (methods.some(method => method.code === current && method.isEligible)) return current;
            const preferredUsdtMethod = isUsdtPayment
                ? methods.find(method => method.code === 'usdt-trc20' && method.isEligible)
                : undefined;
            return preferredUsdtMethod?.code ?? methods.find(method => method.isEligible)?.code ?? '';
        });
    }, [isPending, isUsdtPayment, methods]);

    useEffect(() => {
        if (!canUseReferral || referralAmount) return;
        setReferralAmount((maximumReferralAmount / 100).toFixed(2));
    }, [canUseReferral, maximumReferralAmount, referralAmount]);

    useEffect(() => {
        const token = usdtConfirmationTokenQuery.data?.token;
        if (token) confirmationTokenRef.current = token;
    }, [usdtConfirmationTokenQuery.data?.token]);

    useEffect(() => {
        const paidOrder = usdtPaidOrderQuery.data;
        const token = usdtConfirmationTokenQuery.data?.token;
        if (
            !paidOrder ||
            !token ||
            usdtCompletionLock.current ||
            !isPaymentCompletedOrderState(paidOrder.state)
        ) {
            return;
        }
        usdtCompletionLock.current = true;
        onOrderChange(paidOrder);
        void onComplete(paidOrder, token).catch(() => {
            usdtCompletionLock.current = false;
        });
    }, [onComplete, onOrderChange, usdtConfirmationTokenQuery.data?.token, usdtPaidOrderQuery.data]);

    const copyUsdtAddress = async () => {
        const quote = usdtQuoteQuery.data;
        if (!quote?.receivingAddress || quote.paymentStatus !== 'PENDING') return;
        try {
            await navigator.clipboard.writeText(quote.receivingAddress);
            setCopiedUsdtAddress(true);
            window.setTimeout(() => setCopiedUsdtAddress(false), 1800);
        } catch {
            setPaymentError(
                isZh ? '复制失败，请手动选择并复制钱包地址' : 'Copy failed. Copy the address manually.',
            );
        }
    };

    const isCurrentAttempt = (attempt: PaymentAttempt) =>
        mountedRef.current && scopeRef.current === attempt.scope;
    const rememberAttempt = (attempt: PaymentAttempt) => {
        // This marker contains no confirmation capability or authentication material.
        // Store it before sending money so a hard reload cannot silently authorize another write.
        savePaymentMarker(market.code, customer?.id ?? '', attempt);
        queryClient.setQueryDefaults(attemptQueryKey, { gcTime: Number.POSITIVE_INFINITY });
        queryClient.setQueryData(attemptQueryKey, attempt);
        attemptRef.current = attempt;
        setPendingAttempt(attempt);
    };
    const forgetAttempt = (attempt: PaymentAttempt) => {
        removePaymentMarker(market.code, customer?.id ?? '', attempt);
        for (const [key, value] of queryClient.getQueriesData<PaymentAttempt>({
            queryKey: ['storefront'],
        })) {
            if (key.includes('payment-attempt') && value === attempt)
                queryClient.removeQueries({ queryKey: key, exact: true });
        }
        if (attemptRef.current === attempt) attemptRef.current = null;
        if (isCurrentAttempt(attempt)) setPendingAttempt(null);
    };
    const unknownPaymentMessage = isZh
        ? '付款结果尚未确认，请核对原订单，勿再次付款。也可从我的订单查看或联系客服。'
        : 'The payment result is not confirmed. Check the original order without paying again, or view your orders and contact support.';
    const acceptAttemptOutcome = async (attempt: PaymentAttempt, latest: Order | null): Promise<boolean> => {
        if (!isCurrentAttempt(attempt)) return false;
        if (
            !latest ||
            latest.id !== attempt.orderId ||
            latest.code !== attempt.orderCode ||
            latest.currencyCode !== attempt.currencyCode
        ) {
            setPaymentError(unknownPaymentMessage);
            return false;
        }
        if (isPaymentCompletedOrderState(latest.state)) {
            if (!attempt.token) {
                onOrderChange(latest);
                forgetAttempt(attempt);
                setRecoveredReceipt({ ownerScope, order: latest });
                return true;
            }
            onOrderChange(latest);
            await onComplete(latest, attempt.token);
            forgetAttempt(attempt);
            return true;
        }
        if (latest.state === 'Cancelled') {
            forgetAttempt(attempt);
            onOrderChange(latest);
            setPaymentError(
                isZh
                    ? '订单已取消，请在我的订单查看处理状态。'
                    : 'The order was cancelled. View its status in your orders.',
            );
            return true;
        }
        const coveredBalance = (latest.payments ?? [])
            .filter(
                payment =>
                    payment.method === 'referral-balance' &&
                    ['Authorized', 'Settled'].includes(payment.state),
            )
            .reduce((total, payment) => total + payment.amount, 0);
        if (attempt.kind === 'balance' && coveredBalance >= attempt.balanceBefore + attempt.amount) {
            forgetAttempt(attempt);
            onOrderChange(latest);
            setPaymentError('');
            // The balance write is confirmed; a wallet refresh failure must not replay it.
            void referralOverviewQuery.refetch({ cancelRefetch: false }).catch(() => undefined);
            return true;
        }
        const declined = latest.payments?.some(
            payment =>
                !attempt.paymentIds.includes(payment.id) &&
                payment.method === attempt.method &&
                payment.state === 'Declined',
        );
        if (declined && !attempt.requestId) {
            forgetAttempt(attempt);
            onOrderChange(latest);
            setPaymentError(
                isZh
                    ? '付款已明确被拒绝，可重新选择支付方式。'
                    : 'Payment was declined. You can choose a payment method again.',
            );
            return true;
        }
        onOrderChange(latest);
        setPaymentError(unknownPaymentMessage);
        return false;
    };
    const readAttemptOutcome = async (attempt: PaymentAttempt) => {
        try {
            let receipt;
            if (attempt.requestId) {
                const input = paymentAttemptInput(attempt);
                receipt = await api.paymentAttempt(input);
                if (receipt.requestId !== attempt.requestId) throw new Error('Payment receipt scope changed');
                if (receipt.status === 'NOT_FOUND') receipt = await api.paymentAttempt(input, true);
                if (receipt.requestId !== attempt.requestId) throw new Error('Payment receipt scope changed');
                if (['REJECTED', 'NOT_EXECUTED'].includes(receipt.status)) {
                    const refreshedOrder =
                        receipt.order ??
                        (attempt.token
                            ? await api.orderByConfirmationToken(
                                  attempt.token,
                                  undefined,
                                  attempt.currencyCode,
                              )
                            : await api.order(attempt.orderId, undefined, attempt.currencyCode));
                    if (!isCurrentAttempt(attempt)) return false;
                    if (
                        !refreshedOrder ||
                        refreshedOrder.id !== attempt.orderId ||
                        refreshedOrder.code !== attempt.orderCode ||
                        refreshedOrder.currencyCode !== attempt.currencyCode
                    )
                        throw new Error('Order scope changed');
                    onOrderChange(refreshedOrder);
                    forgetAttempt(attempt);
                    if (isCurrentAttempt(attempt)) {
                        const endedMessage = isZh
                            ? '原付款请求已明确结束且未成功。请核对订单后重新选择付款方式。'
                            : 'The original payment request has ended without a successful payment. Review the order before trying again.';
                        const rejectionMessage =
                            receipt.errorCode === 'NO_ACTIVE_ORDER_ERROR'
                                ? isZh
                                    ? '未能关联当前结算订单，订单已保留。请返回核对原订单，或联系客服。'
                                    : 'This checkout could not be linked to your order. Your order is preserved. Go back to review it or contact support.'
                                : ['ORDER_PAYMENT_STATE_ERROR', 'PAYMENT_REQUEST_SCOPE_CHANGED'].includes(
                                        receipt.errorCode ?? '',
                                    )
                                  ? isZh
                                      ? '订单状态或结算信息已变化，本次付款未执行。请核对原订单后再操作。'
                                      : 'The order status or checkout details changed. This payment was not executed. Review the original order before continuing.'
                                  : storefrontErrorMessage(
                                        { errorCode: receipt.errorCode ?? undefined },
                                        language,
                                        endedMessage,
                                    );
                        setPaymentError(receipt.status === 'REJECTED' ? rejectionMessage : endedMessage);
                    }
                    return true;
                }
            }
            const latest =
                receipt?.order ??
                (attempt.token
                    ? await api.orderByConfirmationToken(attempt.token, undefined, attempt.currencyCode)
                    : await api.order(attempt.orderId, undefined, attempt.currencyCode));
            if (await acceptAttemptOutcome(attempt, latest)) return true;
            if (
                receipt?.status === 'APPLIED' &&
                attempt.kind === 'balance' &&
                latest?.id === attempt.orderId &&
                latest.code === attempt.orderCode &&
                latest.currencyCode === attempt.currencyCode
            ) {
                forgetAttempt(attempt);
                if (isCurrentAttempt(attempt)) {
                    onOrderChange(latest);
                    setPaymentError('');
                    if (attempt.kind === 'balance')
                        void referralOverviewQuery.refetch({ cancelRefetch: false }).catch(() => undefined);
                }
                return true;
            }
            if (isCurrentAttempt(attempt) && receipt?.status === 'APPLIED') {
                setPaymentError(
                    isZh
                        ? '付款请求已提交，原订单仍在处理中。请从我的订单查看或联系客服，勿再次付款。'
                        : 'The payment request was submitted and the original order is still processing. View your orders or contact support without paying again.',
                );
            }
            if (isCurrentAttempt(attempt) && (receipt?.status === 'UNKNOWN' || !attempt.requestId)) {
                setPaymentError(
                    isZh
                        ? '这笔付款需要人工核对。请从我的订单查看并联系客服，核对期间请勿再次付款。'
                        : 'This payment needs manual review. View the original order and contact support without paying again.',
                );
            }
            return false;
        } catch {
            if (isCurrentAttempt(attempt)) setPaymentError(unknownPaymentMessage);
            return false;
        }
    };
    const checkPendingPayment = async () => {
        const attempt = attemptRef.current;
        const lock = submissionLock.current;
        if (!attempt || attempt.scope !== paymentScope || lock.busy) return;
        lock.busy = true;
        setSubmitting(true);
        try {
            await readAttemptOutcome(attempt);
        } finally {
            lock.busy = false;
            if (isCurrentAttempt(attempt)) setSubmitting(false);
        }
    };
    const createAttempt = async (kind: PaymentAttempt['kind'], amount: number): Promise<PaymentAttempt> => {
        if (!order) throw new Error('No checkout order');
        const token = confirmationTokenRef.current || (await api.createOrderConfirmationToken()).token;
        if (!token) throw new Error('Missing order confirmation token');
        if (mountedRef.current && scopeRef.current === paymentScope) confirmationTokenRef.current = token;
        return {
            requestId: crypto.randomUUID(),
            scope: paymentScope,
            orderId: order.id,
            orderCode: order.code,
            currencyCode: order.currencyCode,
            token,
            kind,
            method: kind === 'balance' ? 'referral-balance' : selectedMethod,
            amount,
            balanceBefore: appliedReferralAmount,
            paymentIds: order.payments?.map(payment => payment.id) ?? [],
        };
    };
    const handleAttemptError = async (attempt: PaymentAttempt | undefined, requestError: unknown) => {
        if (!mountedRef.current || scopeRef.current !== paymentScope) return;
        if (
            !attempt ||
            (!attempt.acknowledged &&
                !attempt.requestId &&
                (paymentDefinitelyRejected(requestError) ||
                    requestError instanceof PaymentAttemptStorageError)) ||
            requestError instanceof PaymentAttemptStorageError
        ) {
            if (attempt) forgetAttempt(attempt);
            setPaymentError(
                requestError instanceof PaymentAttemptStorageError
                    ? isZh
                        ? '浏览器无法保存付款核对记录，请恢复本站会话存储后再试。'
                        : 'The browser could not keep the payment-check record. Enable session storage before paying.'
                    : storefrontErrorMessage(requestError, language),
            );
            if (storefrontErrorCode(requestError) === 'COUPON_REMOVED_DURING_CHECKOUT_ERROR') {
                const refreshed = await api.cart().catch(() => null);
                if (refreshed?.checkoutOrder && scopeRef.current === paymentScope && mountedRef.current)
                    onOrderChange(refreshed.checkoutOrder);
            }
            return;
        }
        setPaymentError(unknownPaymentMessage);
        await readAttemptOutcome(attempt);
    };
    const applyReferralBalance = async () => {
        const lock = submissionLock.current;
        if (lock.busy || attemptRef.current || !isPending) return;
        const amount = Math.round(Number(referralAmount) * 100);
        if (!Number.isInteger(amount) || amount <= 0 || amount > maximumReferralAmount) {
            setPaymentError(
                isZh
                    ? '请输入不超过可用余额和待支付金额的有效金额'
                    : 'Enter a valid amount within your available balance',
            );
            return;
        }
        lock.busy = true;
        setApplyingReferral(true);
        setPaymentError('');
        let attempt: PaymentAttempt | undefined;
        try {
            attempt = await createAttempt('balance', amount);
            if (!isCurrentAttempt(attempt)) return;
            rememberAttempt(attempt);
            const result = await api.useReferralBalance(amount, paymentAttemptInput(attempt));
            if (!isCurrentAttempt(attempt)) return;
            attempt.acknowledged = true;
            if (!(await acceptAttemptOutcome(attempt, result.order))) await readAttemptOutcome(attempt);
        } catch (requestError) {
            await handleAttemptError(attempt, requestError);
        } finally {
            lock.busy = false;
            if (mountedRef.current && scopeRef.current === paymentScope) setApplyingReferral(false);
        }
    };

    const submitPayment = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (attemptRef.current?.scope === paymentScope) {
            await checkPendingPayment();
            return;
        }
        const lock = submissionLock.current;
        if (availability.status !== 'READY' || !isPending || !selectedMethod || lock.busy) return;
        lock.busy = true;
        setSubmitting(true);
        setPaymentError('');
        let attempt: PaymentAttempt | undefined;
        try {
            attempt = await createAttempt('payment', outstandingAmount);
            if (!isCurrentAttempt(attempt)) return;
            rememberAttempt(attempt);
            // Preload failures are display failures, never proof that payment did not execute.
            void preloadStorefrontRouteComponent('order-confirmation').catch(() => undefined);
            const paidOrder = await api.addPaymentToOrder(selectedMethod, {
                storefrontPaymentAttempt: paymentAttemptInput(attempt),
            });
            if (!isCurrentAttempt(attempt)) return;
            attempt.acknowledged = true;
            if (!(await acceptAttemptOutcome(attempt, paidOrder))) await readAttemptOutcome(attempt);
        } catch (requestError) {
            await handleAttemptError(attempt, requestError);
        } finally {
            lock.busy = false;
            if (mountedRef.current && scopeRef.current === paymentScope) setSubmitting(false);
        }
    };

    if (!order || !cart || !isPending || recoveredOrder) {
        const hasUnresolvedPayment = allAttempts.length > 0;
        return (
            <Subpage
                title={isZh ? '选择支付方式' : 'Choose payment'}
                language={language}
                onBack={() =>
                    returnToStorefrontRoute(router, { name: hasUnresolvedPayment ? 'orders' : 'cart' })
                }
            >
                <EmptyState
                    icon={<WalletCards />}
                    title={
                        recoveredOrder
                            ? recoveredOrder.state === 'AwaitingManualPayment'
                                ? isZh
                                    ? '订单已提交，待客服核款'
                                    : 'Order submitted, awaiting payment confirmation'
                                : isZh
                                  ? '付款已确认'
                                  : 'Payment confirmed'
                            : hasUnresolvedPayment
                              ? isZh
                                  ? '请核对原付款结果'
                                  : 'Check your original payment'
                              : isZh
                                ? '没有待支付订单'
                                : 'No order awaiting payment'
                    }
                    detail={
                        recoveredOrder
                            ? recoveredOrder.state === 'AwaitingManualPayment'
                                ? isZh
                                    ? `订单 ${recoveredOrder.code} 已保留，请联系客服核实实际到账。`
                                    : `Order ${recoveredOrder.code} is preserved. Contact support to verify your payment.`
                                : isZh
                                  ? `订单 ${recoveredOrder.code} 的付款已确认，请从我的订单查看最新状态。`
                                  : `Payment for ${recoveredOrder.code} is confirmed. View the latest status in your orders.`
                            : hasUnresolvedPayment
                              ? paymentError || unknownPaymentMessage
                              : isZh
                                ? '请从我的订单查看最新状态，或返回购物车结算。'
                                : 'View the latest status in your orders, or return to checkout.'
                    }
                    action={
                        paymentOutcomePending && !recoveredOrder
                            ? isZh
                                ? '核对付款结果'
                                : 'Check payment result'
                            : isZh
                              ? '查看我的订单'
                              : 'View my orders'
                    }
                    onAction={() =>
                        paymentOutcomePending && !recoveredOrder
                            ? void checkPendingPayment()
                            : navigateTo({ name: 'orders' })
                    }
                    secondaryAction={
                        paymentOutcomePending && !recoveredOrder ? (
                            <button
                                type="button"
                                className="payment-secondary-action min-h-11 px-4 type-action"
                                onClick={() => navigateTo({ name: 'orders' })}
                            >
                                {isZh ? '查看我的订单' : 'View my orders'}
                            </button>
                        ) : undefined
                    }
                />
            </Subpage>
        );
    }

    return (
        <main className="page subpage payment-page">
            <SubHeader
                title={isZh ? '选择支付方式' : 'Choose payment'}
                language={language}
                onBack={() =>
                    paymentOutcomePending || submitting || applyingReferral
                        ? navigateTo({ name: 'orders' })
                        : onCancel(order)
                }
            />
            <form className="payment-layout" onSubmit={event => void submitPayment(event)}>
                <div className="payment-main">
                    {isUsdtPayment ? (
                        <section className="payment-usdt-quote p-4" role="note">
                            <div className="flex items-start gap-3">
                                <WalletCards
                                    className="mt-0.5 size-5 text-[var(--success)]"
                                    aria-hidden="true"
                                />
                                <div className="min-w-0 flex-1">
                                    <strong className="block text-[var(--text)]">
                                        {isZh ? 'USDT 结账锁价' : 'Locked USDT checkout quote'}
                                    </strong>
                                    {usdtQuoteQuery.data ? (
                                        <>
                                            <span className="mt-1 block type-page weight-bold text-[var(--success)]">
                                                ₮{usdtQuoteQuery.data.usdtAmount.toFixed(6)}
                                            </span>
                                            <small className="mt-2 block [line-height:var(--line-height-body)] text-[var(--muted)]">
                                                {usdtQuoteDescription(usdtQuoteQuery.data, locale, language)}
                                            </small>
                                            <div className="mt-3 payment-quote-details p-3">
                                                <div className="flex items-center justify-between gap-3">
                                                    <span className="type-helper weight-bold text-[var(--muted)]">
                                                        {usdtQuoteQuery.data.network} USDT
                                                    </span>
                                                    <span className="type-helper weight-semibold text-[var(--success)]">
                                                        {usdtQuoteQuery.data.paymentStatus === 'PENDING'
                                                            ? isZh
                                                                ? '等待链上到账'
                                                                : 'Awaiting transfer'
                                                            : usdtQuoteQuery.data.paymentStatus ===
                                                                'MANUAL_REVIEW'
                                                              ? isZh
                                                                  ? '待人工复核'
                                                                  : 'Awaiting review'
                                                              : usdtQuoteQuery.data.paymentStatus ===
                                                                  'SETTLED'
                                                                ? isZh
                                                                    ? '已确认付款'
                                                                    : 'Payment confirmed'
                                                                : isZh
                                                                  ? '报价已过期'
                                                                  : 'Quote expired'}
                                                    </span>
                                                </div>
                                                <code className="mt-2 block break-all type-body weight-bold text-[var(--text)]">
                                                    {usdtQuoteQuery.data.receivingAddress}
                                                </code>
                                                <button
                                                    type="button"
                                                    className="mt-3 inline-flex min-h-10 items-center gap-2 payment-secondary-action px-3 type-action"
                                                    disabled={usdtQuoteQuery.data.paymentStatus !== 'PENDING'}
                                                    onClick={() => void copyUsdtAddress()}
                                                >
                                                    <Copy aria-hidden="true" className="size-4" />
                                                    {copiedUsdtAddress
                                                        ? isZh
                                                            ? '已复制'
                                                            : 'Copied'
                                                        : isZh
                                                          ? '复制收款地址'
                                                          : 'Copy address'}
                                                </button>
                                            </div>
                                            <small className="mt-2 block break-all [line-height:var(--line-height-body)] text-[var(--muted)]">
                                                {isZh ? '钱包校验码：' : 'Wallet verification: '}
                                                {usdtQuoteQuery.data.receivingAddressFingerprint.slice(0, 16)}
                                            </small>
                                            <small className="mt-1 block [line-height:var(--line-height-body)] weight-semibold text-[var(--warning)]">
                                                {usdtQuoteQuery.data.paymentStatus === 'MANUAL_REVIEW'
                                                    ? isZh
                                                        ? '这笔付款需要人工复核，请停止继续转账并联系客服。'
                                                        : 'This payment needs manual review. Do not send another transfer.'
                                                    : isZh
                                                      ? `只能通过 TRC20 转入，并且必须准确支付 ₮${usdtQuoteQuery.data.usdtAmount.toFixed(6)}。` +
                                                        '请勿使用 ERC20 或其他网络。系统确认固化到账及付款归属后进入待发货；归属不明确的付款需人工复核。'
                                                      : `Send exactly ₮${usdtQuoteQuery.data.usdtAmount.toFixed(6)} over TRC20 only. ` +
                                                        'Other networks are not supported. Fulfillment follows solidified confirmation and payment attribution. ' +
                                                        'Ambiguous payments require manual review.'}
                                            </small>
                                        </>
                                    ) : usdtQuoteQuery.isLoading ? (
                                        <span className="mt-2 block type-body text-[var(--muted)]">
                                            {isZh ? '正在锁定当前报价…' : 'Locking the current quote…'}
                                        </span>
                                    ) : (
                                        <span className="mt-2 block type-body text-[var(--danger)]">
                                            {usdtQuoteQuery.error instanceof Error
                                                ? storefrontErrorMessage(usdtQuoteQuery.error, language)
                                                : isZh
                                                  ? '暂时无法生成 USDT 报价'
                                                  : 'Could not create a USDT quote'}
                                        </span>
                                    )}
                                </div>
                            </div>
                        </section>
                    ) : null}
                    {isUsdtPayment && usdtQuoteQuery.data && usdtTokenError ? (
                        <InlineError
                            message={usdtTokenError}
                            action={
                                usdtConfirmationTokenQuery.isFetching
                                    ? isZh
                                        ? '正在准备…'
                                        : 'Preparing…'
                                    : isZh
                                      ? '重试到账查询'
                                      : 'Retry payment tracking'
                            }
                            onAction={() => void usdtConfirmationTokenQuery.refetch({ cancelRefetch: false })}
                        />
                    ) : null}
                    {customer && !isUsdtPayment && referralProgramQuery.data?.enabled && (
                        <section className="payment-method-section">
                            <h2>{isZh ? '返利余额抵扣' : 'Referral balance'}</h2>
                            <div className="payment-balance-panel p-4">
                                <div className="flex items-center justify-between gap-3">
                                    <span className="flex items-center gap-2 weight-bold text-[var(--text)]">
                                        <Gift
                                            aria-hidden="true"
                                            className="size-4 text-[var(--interaction-ink)]"
                                        />
                                        {isZh ? '可用余额' : 'Available balance'}
                                    </span>
                                    <strong className="text-[var(--interaction-ink)]">
                                        {formatSettlementMoney(
                                            referralWallet?.availableBalance ?? 0,
                                            order.currencyCode,
                                            locale,
                                        )}
                                    </strong>
                                </div>
                                {appliedReferralAmount > 0 ? (
                                    <p className="mb-0 mt-3 type-body weight-semibold text-[var(--success)]">
                                        {isZh
                                            ? `已抵扣 ${formatSettlementMoney(appliedReferralAmount, order.currencyCode, locale)}，剩余金额请继续选择支付方式。`
                                            : `${formatSettlementMoney(appliedReferralAmount, order.currencyCode, locale)} applied. Choose a method for the remainder.`}
                                    </p>
                                ) : canUseReferral ? (
                                    <div className="mt-3 flex gap-2">
                                        <label className="sr-only" htmlFor="referral-balance-amount">
                                            {isZh ? '返利余额抵扣金额' : 'Referral balance amount'}
                                        </label>
                                        <span className={referralCurrencyBadgeClassName}>
                                            {order.currencyCode}
                                        </span>
                                        <input
                                            id="referral-balance-amount"
                                            className="payment-balance-input min-w-0 flex-1 px-3 type-input"
                                            type="number"
                                            min="0.01"
                                            max={(maximumReferralAmount / 100).toFixed(2)}
                                            step="0.01"
                                            value={referralAmount}
                                            disabled={applyingReferral || submitting || paymentOutcomePending}
                                            onChange={event => setReferralAmount(event.currentTarget.value)}
                                        />
                                        <button
                                            type="button"
                                            className="payment-secondary-action min-h-11 px-4 weight-bold"
                                            disabled={applyingReferral || submitting || paymentOutcomePending}
                                            onClick={() => void applyReferralBalance()}
                                        >
                                            {applyingReferral
                                                ? isZh
                                                    ? '抵扣中…'
                                                    : 'Applying…'
                                                : isZh
                                                  ? '使用余额'
                                                  : 'Apply'}
                                        </button>
                                    </div>
                                ) : (
                                    <p className="mb-0 mt-3 type-body text-[var(--muted)]">
                                        {referralProgramQuery.data.allowBalanceSpend
                                            ? isZh
                                                ? '当前币种暂无可用返利余额。'
                                                : 'No referral balance is available in this currency.'
                                            : isZh
                                              ? '店铺暂时关闭了返利余额消费。'
                                              : 'Referral balance spending is temporarily paused.'}
                                    </p>
                                )}
                            </div>
                        </section>
                    )}
                    <section className="payment-method-section">
                        <h2>{isZh ? '支付方式' : 'Payment method'}</h2>
                        {!loading && methodLoadError && methods.length > 0 && (
                            <InlineError
                                message={methodLoadError}
                                action={isZh ? '重试' : 'Retry'}
                                onAction={() => void methodsQuery.refetch({ cancelRefetch: false })}
                            />
                        )}
                        {loading ? (
                            <PageSkeleton label={isZh ? '正在加载支付方式' : 'Loading payment methods'} />
                        ) : methodLoadError && !methods.length ? (
                            <InlineError
                                message={methodLoadError}
                                action={isZh ? '重试' : 'Retry'}
                                onAction={() => void methodsQuery.refetch({ cancelRefetch: false })}
                            />
                        ) : methods.length ? (
                            <fieldset className="payment-method-list">
                                <legend className="sr-only">
                                    {isZh ? '选择支付方式' : 'Choose a payment method'}
                                </legend>
                                {methods.map(method => (
                                    <label
                                        key={method.id}
                                        className={selectedMethod === method.code ? 'is-selected' : undefined}
                                    >
                                        <input
                                            type="radio"
                                            name="paymentMethod"
                                            value={method.code}
                                            checked={selectedMethod === method.code}
                                            disabled={
                                                !method.isEligible ||
                                                submitting ||
                                                applyingReferral ||
                                                paymentOutcomePending
                                            }
                                            onChange={event => setSelectedMethod(event.currentTarget.value)}
                                        />
                                        <WalletCards aria-hidden="true" />
                                        <span>
                                            <strong>{method.name}</strong>
                                            <small>
                                                {method.isEligible
                                                    ? method.description ||
                                                      (isTestPaymentMethod(method)
                                                          ? isZh
                                                              ? '模拟付款，不真实扣款或交付'
                                                              : 'Simulated payment without a real charge or delivery'
                                                          : isZh
                                                            ? '可用于当前订单'
                                                            : 'Available for this order')
                                                    : storefrontErrorMessage(
                                                          method.eligibilityMessage,
                                                          language,
                                                          isZh
                                                              ? '当前订单不可用'
                                                              : 'Unavailable for this order',
                                                      )}
                                            </small>
                                        </span>
                                        <Check aria-hidden="true" />
                                    </label>
                                ))}
                            </fieldset>
                        ) : availability.status === 'NOT_CONFIGURED' ? (
                            <InlineError
                                message={
                                    isZh
                                        ? isTestMode
                                            ? '当前没有可用的本地测试支付方式'
                                            : '暂未接入支付方式，订单已保留'
                                        : isTestMode
                                          ? 'No local test payment method is available'
                                          : 'No payment provider is configured. Your order is preserved.'
                                }
                                action={isZh ? '重试' : 'Retry'}
                                onAction={() => void methodsQuery.refetch({ cancelRefetch: false })}
                            />
                        ) : (
                            <InlineError
                                message={storefrontErrorMessage(
                                    methods[0]?.eligibilityMessage,
                                    language,
                                    isZh
                                        ? '当前订单暂不满足支付条件，请返回修改订单'
                                        : 'This order is not currently eligible for payment. Return to edit it.',
                                )}
                            />
                        )}
                        {paymentError && !paymentOutcomePending && methods.length > 0 && (
                            <InlineError message={paymentError} />
                        )}
                    </section>
                    {isUsdtPayment && paymentError ? <InlineError message={paymentError} /> : null}
                    {paymentOutcomePending ? (
                        <InlineError
                            message={paymentError || unknownPaymentMessage}
                            action={isZh ? '查看我的订单' : 'View my orders'}
                            onAction={() => navigateTo({ name: 'orders' })}
                        />
                    ) : null}
                </div>
                <aside className="payment-summary" aria-label={isZh ? '订单摘要' : 'Order summary'}>
                    <header>
                        <span>{isZh ? '订单号' : 'Order'}</span>
                        <strong>{order.code}</strong>
                    </header>
                    <div className="payment-summary-lines">
                        {order.lines.map(line => (
                            <div key={line.id}>
                                <span>{line.productVariant.name}</span>
                                <small>×{line.quantity}</small>
                                <b>{formatMoney(line.linePriceWithTax, order.currencyCode, locale)}</b>
                            </div>
                        ))}
                    </div>
                    <dl className="price-summary">
                        <div>
                            <dt>{isZh ? '商品小计' : 'Subtotal'}</dt>
                            <dd>{formatMoney(order.subTotalWithTax, order.currencyCode, locale)}</dd>
                        </div>
                        <div>
                            <dt>{isZh ? '配送费' : 'Delivery'}</dt>
                            <dd>{formatMoney(order.shippingWithTax, order.currencyCode, locale)}</dd>
                        </div>
                        {order.checkoutShipping && (
                            <div className="shipping-estimate-detail">
                                <dt>{isZh ? '配送时效' : 'Delivery estimate'}</dt>
                                <dd>{shippingEstimate(order, language)}</dd>
                            </div>
                        )}
                        <TaxSummaryRows
                            order={order}
                            locale={locale}
                            language={language}
                            useDisplayCurrency
                        />
                        <div className="summary-total">
                            <dt>
                                {isUsdtPayment
                                    ? isZh
                                        ? '订单计价合计'
                                        : 'Order total'
                                    : isZh
                                      ? '应付合计'
                                      : 'Total due'}
                            </dt>
                            <dd>{formatMoney(order.totalWithTax, order.currencyCode, locale)}</dd>
                        </div>
                        {appliedReferralAmount > 0 && (
                            <div>
                                <dt>{isZh ? '返利余额抵扣' : 'Referral balance'}</dt>
                                <dd>-{formatMoney(appliedReferralAmount, order.currencyCode, locale)}</dd>
                            </div>
                        )}
                        {otherCoveredAmount > 0 && (
                            <div>
                                <dt>{isZh ? '已付／已授权' : 'Paid or authorized'}</dt>
                                <dd>-{formatMoney(otherCoveredAmount, order.currencyCode, locale)}</dd>
                            </div>
                        )}
                        {appliedReferralAmount + otherCoveredAmount > 0 && (
                            <div className="summary-total">
                                <dt>{isZh ? '剩余待支付' : 'Remaining due'}</dt>
                                <dd>{formatMoney(outstandingAmount, order.currencyCode, locale)}</dd>
                            </div>
                        )}
                        {isUsdtPayment && (
                            <div className="summary-total">
                                <dt>{isZh ? 'USDT 锁价应付' : 'Locked USDT due'}</dt>
                                <dd>
                                    {usdtQuoteQuery.data
                                        ? `₮${usdtQuoteQuery.data.usdtAmount.toFixed(6)}`
                                        : isZh
                                          ? '正在锁价…'
                                          : 'Locking quote…'}
                                </dd>
                            </div>
                        )}
                    </dl>
                    {isUsdtPayment && !paymentOutcomePending ? (
                        <button
                            type="button"
                            disabled={
                                !usdtConfirmationTokenQuery.data?.token || usdtPaidOrderQuery.isFetching
                            }
                            onClick={() => void usdtPaidOrderQuery.refetch({ cancelRefetch: false })}
                        >
                            <WalletCards aria-hidden="true" />
                            {usdtPaidOrderQuery.isFetching
                                ? isZh
                                    ? '正在检查链上到账'
                                    : 'Checking payment'
                                : isZh
                                  ? '立即检查到账'
                                  : 'Check payment now'}
                        </button>
                    ) : (
                        <button
                            type="submit"
                            disabled={
                                submitting ||
                                applyingReferral ||
                                (!paymentOutcomePending && (!selectedMethod || loading))
                            }
                        >
                            <WalletCards aria-hidden="true" />
                            {paymentOutcomePending
                                ? submitting || applyingReferral
                                    ? isZh
                                        ? '正在核对付款结果'
                                        : 'Checking payment result'
                                    : isZh
                                      ? '核对付款结果'
                                      : 'Check payment result'
                                : submitting
                                  ? isOfflineManual
                                      ? isZh
                                          ? '正在提交订单'
                                          : 'Submitting order'
                                      : isTestMode
                                        ? isZh
                                            ? '正在完成测试支付'
                                            : 'Completing test payment'
                                        : isZh
                                          ? '正在提交支付'
                                          : 'Submitting payment'
                                  : isOfflineManual
                                    ? isZh
                                        ? '提交订单并联系客服'
                                        : 'Submit order and contact support'
                                    : isTestMode
                                      ? isZh
                                          ? '确认测试支付'
                                          : 'Confirm test payment'
                                      : isZh
                                        ? '确认支付'
                                        : 'Confirm payment'}
                        </button>
                    )}
                    <button
                        type="button"
                        className="payment-edit-order"
                        disabled={
                            submitting ||
                            applyingReferral ||
                            paymentOutcomePending ||
                            appliedReferralAmount > 0
                        }
                        onClick={() => onCancel(order)}
                    >
                        {appliedReferralAmount === 0 && <ArrowLeft aria-hidden="true" />}
                        {appliedReferralAmount > 0
                            ? isZh
                                ? '余额已抵扣，订单需完成支付'
                                : 'Balance applied; complete payment'
                            : isZh
                              ? '返回修改订单'
                              : 'Return to edit order'}
                    </button>
                </aside>
            </form>
        </main>
    );
}

export function OrderConfirmationPage({
    api,
    code,
    confirmationToken,
    submittedOrder,
    customer,
    market,
    locale,
    language,
}: {
    api: ShopApi;
    code: string;
    confirmationToken: string;
    submittedOrder?: Pick<Order, 'code' | 'state' | 'currencyCode'> | null;
    customer: ActiveCustomer | null;
    market: MarketConfig;
    locale: string;
    language: StorefrontLanguage;
}) {
    const navigate = useNavigate();
    const router = useRouter();
    const navigateTo = (route: PaymentRoute) => void navigate(routeNavigateOptions(route) as never);
    const isZh = language === 'zh';
    const confirmedSubmission =
        submittedOrder?.code === code && isPaymentCompletedOrderState(submittedOrder.state)
            ? submittedOrder
            : null;
    const orderQuery = useQuery({
        queryKey: [
            ...storefrontQueryKeys.orderByCode(
                storefrontQueryKeys.market(market),
                languageCodeFor(language),
                code,
            ),
            confirmationToken,
            ...(confirmedSubmission ? [confirmedSubmission.currencyCode] : []),
        ],
        queryFn: ({ signal }) =>
            api.orderByConfirmationToken(confirmationToken, signal, confirmedSubmission?.currencyCode),
        enabled: Boolean(code && confirmationToken),
        staleTime: 0,
        refetchOnMount: 'always',
        refetchInterval: query => orderStatusRefreshInterval(query.state.data?.state),
        // @ephemeral-sensitive: confirmation-token results require a new read for each confirmation owner.
        gcTime: 0,
    });
    const order =
        code &&
        confirmationToken &&
        orderQuery.isFetchedAfterMount &&
        !orderQuery.isError &&
        !orderQuery.isPaused &&
        orderQuery.data?.code === code
            ? orderQuery.data
            : null;
    const usdtReceipt = order ? usdtPaymentReceipt(order) : null;
    const isTestOrder = order != null && isSettledTestOrder(order);
    const isAwaitingManual = order?.state === 'AwaitingManualPayment';
    const [copiedOrderCode, setCopiedOrderCode] = useState(false);
    useEffect(() => {
        setCopiedOrderCode(false);
    }, [order?.code]);
    useEffect(() => {
        if (!copiedOrderCode) return;
        const timer = window.setTimeout(() => setCopiedOrderCode(false), 2500);
        return () => window.clearTimeout(timer);
    }, [copiedOrderCode]);
    const needsAdditionalPayment = order?.state === 'ArrangingAdditionalPayment';
    const isBeingModified = order?.state === 'Modifying';
    const isCancelled = order?.state === 'Cancelled';
    const loading = Boolean(
        code &&
        confirmationToken &&
        (orderQuery.isLoading || (orderQuery.isFetching && !orderQuery.isFetchedAfterMount)),
    );
    const loadError = orderQuery.isPaused
        ? offlineLoadError(language)
        : orderQuery.error instanceof Error
          ? storefrontErrorMessage(orderQuery.error, language)
          : '';

    if (loading) {
        return (
            <Subpage
                title={
                    confirmedSubmission
                        ? isZh
                            ? '订单已提交'
                            : 'Order submitted'
                        : isZh
                          ? '订单确认'
                          : 'Order confirmation'
                }
                language={language}
                onBack={() => returnToStorefrontRoute(router, { name: 'home' })}
            >
                <PageSkeleton label={isZh ? '正在加载订单结果' : 'Loading order result'} />
            </Subpage>
        );
    }
    if (!order) {
        return (
            <Subpage
                title={
                    confirmedSubmission
                        ? isZh
                            ? '订单已提交'
                            : 'Order submitted'
                        : isZh
                          ? '订单确认'
                          : 'Order confirmation'
                }
                language={language}
                onBack={() => returnToStorefrontRoute(router, { name: 'home' })}
            >
                <EmptyState
                    icon={<Package />}
                    title={
                        confirmedSubmission
                            ? isZh
                                ? '订单已提交，详情暂时无法加载'
                                : 'Order submitted; details are unavailable'
                            : isZh
                              ? '无法读取订单'
                              : 'Could not retrieve the order'
                    }
                    detail={
                        confirmedSubmission
                            ? isZh
                                ? '请勿重复下单。可以重试读取，或从我的订单查看原订单。'
                                : 'Do not place another order. Retry reading the result or view the original order in My orders.'
                            : loadError ||
                              (isZh
                                  ? confirmationToken
                                      ? '确认链接可能已过期，请登录账户后从订单列表查看'
                                      : '确认链接缺少安全令牌，请登录账户后从订单列表查看'
                                  : confirmationToken
                                    ? 'The confirmation link may have expired. Sign in to view your orders.'
                                    : 'The confirmation link is missing its security token. Sign in to view your orders.')
                    }
                    action={
                        confirmationToken
                            ? isZh
                                ? '重试读取'
                                : 'Retry reading'
                            : isZh
                              ? '查看我的订单'
                              : 'View my orders'
                    }
                    onAction={() =>
                        confirmationToken
                            ? void orderQuery.refetch({ cancelRefetch: false })
                            : navigateTo({ name: 'orders' })
                    }
                />
                {confirmedSubmission && (
                    <p>
                        {isZh ? '订单号' : 'Order number'} {confirmedSubmission.code}
                    </p>
                )}
                {confirmationToken && (
                    <button
                        type="button"
                        className="secondary-action"
                        onClick={() => navigateTo({ name: 'orders' })}
                    >
                        {isZh ? '查看我的订单' : 'View my orders'}
                    </button>
                )}
            </Subpage>
        );
    }
    const confirmationTone = isCancelled
        ? 'is-danger'
        : needsAdditionalPayment || isBeingModified
          ? 'is-alert'
          : isAwaitingManual
            ? 'is-pending'
            : 'is-success';
    const heroTitle = isAwaitingManual
        ? isZh
            ? '订单已提交，待客服确认收款'
            : 'Order submitted, awaiting payment confirmation'
        : isTestOrder
          ? isZh
              ? '测试支付成功'
              : 'Test payment complete'
          : needsAdditionalPayment
            ? isZh
                ? '订单待补款'
                : 'Additional payment needed'
            : isBeingModified
              ? isZh
                  ? '商家正在调整订单'
                  : 'The merchant is updating your order'
              : isCancelled
                ? isZh
                    ? '订单已取消'
                    : 'Order cancelled'
                : isZh
                  ? '订单提交成功'
                  : 'Order confirmed';
    const heroDetail = isAwaitingManual
        ? isZh
            ? '请复制订单号并联系客服。客服核实实际到账后，商家会处理交付。'
            : 'Copy your order number and contact support. Delivery starts after support verifies your payment.'
        : isTestOrder
          ? isZh
              ? '测试付款和订单流程已完成，未真实扣款、发货或扣库存，不计入收入和返利。'
              : 'Test checkout is complete. No real charge, delivery, stock deduction, revenue or rewards.'
          : needsAdditionalPayment
            ? isZh
                ? '订单金额已调整，请核对下方补款金额与支付方式后确认支付。'
                : 'Your order total changed. Review the additional amount and payment method before confirming.'
            : isBeingModified
              ? isZh
                  ? '请等待商家结束修改，订单会显示更新后的处理状态。'
                  : 'Wait for the merchant to finish the update and check the order status.'
              : isCancelled
                ? isZh
                    ? '交付已停止。如已付款，请查看退款进度或联系商家。'
                    : 'Delivery has stopped. If you paid, check the refund status or contact the merchant.'
                : isZh
                  ? '支付状态已更新，请保留订单号。'
                  : 'The payment status has been updated. Keep your order number.';
    const hasDigitalItems = orderHasDigitalDelivery(order);
    const confirmationSteps: Array<{
        title: string;
        detail: string;
        state: 'done' | 'current' | 'upcoming' | 'danger';
    }> = isAwaitingManual
        ? [
              {
                  title: isZh ? '订单已提交' : 'Order submitted',
                  detail: isZh ? '商品清单已保留' : 'Order details saved',
                  state: 'done',
              },
              {
                  title: isZh ? '联系客服核款' : 'Contact support',
                  detail: isZh ? '出示订单号核实到账' : 'Share code to verify payment',
                  state: 'current',
              },
              {
                  title: isZh ? '核实后交付' : 'Merchant delivery',
                  detail: isZh ? '确认收款后安排交付' : 'Starts after verification',
                  state: 'upcoming',
              },
          ]
        : isTestOrder
          ? [
                {
                    title: isZh ? '测试下单完成' : 'Test checkout done',
                    detail: isZh ? '付款流程已验证' : 'Flow verified',
                    state: 'done',
                },
                {
                    title: isZh ? '未真实扣款' : 'No real charge',
                    detail: isZh ? '仅用于本地或预览验收' : 'Simulated payment only',
                    state: 'done',
                },
                {
                    title: isZh ? '不扣库存与返利' : 'No stock or reward',
                    detail: isZh ? '不计入店铺收入统计' : 'Excluded from revenue',
                    state: 'done',
                },
            ]
          : needsAdditionalPayment
            ? [
                  {
                      title: isZh ? '订单金额已更新' : 'Order adjusted',
                      detail: isZh ? '商家调整了订单应付' : 'Order total updated',
                      state: 'done',
                  },
                  {
                      title: isZh ? '核对并补款' : 'Pay balance',
                      detail: isZh ? '请在下方完成差额支付' : 'Complete payment below',
                      state: 'current',
                  },
                  {
                      title: isZh ? '继续安排交付' : 'Resume delivery',
                      detail: isZh ? '补款到账后继续处理' : 'Starts once settled',
                      state: 'upcoming',
                  },
              ]
            : isBeingModified
              ? [
                    {
                        title: isZh ? '订单已创建' : 'Order created',
                        detail: isZh ? '订单信息已保留' : 'Order record saved',
                        state: 'done',
                    },
                    {
                        title: isZh ? '商家调整中' : 'Merchant updating',
                        detail: isZh ? '正在修改商品或金额' : 'Updating items or total',
                        state: 'current',
                    },
                    {
                        title: isZh ? '查看最新结果' : 'Check update',
                        detail: isZh ? '调整完成后自动同步' : 'Status refreshes here',
                        state: 'upcoming',
                    },
                ]
              : isCancelled
                ? [
                      {
                          title: isZh ? '订单已提交' : 'Order submitted',
                          detail: isZh ? '订单记录已保留' : 'Order record kept',
                          state: 'done',
                      },
                      {
                          title: isZh ? '订单已取消' : 'Order cancelled',
                          detail: isZh ? '交付流程已停止' : 'Delivery has stopped',
                          state: 'danger',
                      },
                      {
                          title: isZh ? '核对退款进度' : 'Check refund',
                          detail: isZh ? '如已付款请联系客服' : 'Contact support if paid',
                          state: 'upcoming',
                      },
                  ]
                : [
                      {
                          title: isZh ? '订单已确认' : 'Order confirmed',
                          detail: isZh ? '支付状态已更新' : 'Payment updated',
                          state: 'done',
                      },
                      {
                          title: isZh ? '商家准备中' : 'Preparing order',
                          detail: hasDigitalItems
                              ? isZh
                                  ? '数字内容准备就绪中'
                                  : 'Preparing digital items'
                              : isZh
                                ? '正在安排打包与履约'
                                : 'Preparing shipment',
                          state: 'current',
                      },
                      {
                          title: isZh ? '完成交付' : 'Delivery complete',
                          detail: hasDigitalItems
                              ? isZh
                                  ? '在下方或安全链接领取'
                                  : 'Claim below or via link'
                              : isZh
                                ? '可在订单页查看物流'
                                : 'Track in My orders',
                          state: 'upcoming',
                      },
                  ];
    const copyOrderCode = () => {
        if (!navigator.clipboard?.writeText) {
            setCopiedOrderCode(false);
            return;
        }
        void navigator.clipboard
            .writeText(order.code)
            .then(() => setCopiedOrderCode(true))
            .catch(() => setCopiedOrderCode(false));
    };

    return (
        <main className="page subpage order-confirmation-page">
            <div className="order-confirmation-main">
                <section className={`order-confirmation-hero ${confirmationTone}`}>
                    <div className="order-confirmation-hero-head">
                        <span className={`order-confirmation-icon ${confirmationTone}`}>
                            {isAwaitingManual ? (
                                <Clock aria-hidden="true" />
                            ) : needsAdditionalPayment || isBeingModified || isCancelled ? (
                                <CircleAlert aria-hidden="true" />
                            ) : (
                                <CircleCheck aria-hidden="true" />
                            )}
                        </span>
                        <div className="order-confirmation-hero-heading">
                            <p>
                                {isTestOrder
                                    ? isZh
                                        ? '测试订单'
                                        : 'Test order'
                                    : isZh
                                      ? '订单状态'
                                      : 'Order status'}
                            </p>
                            <h1>{heroTitle}</h1>
                        </div>
                    </div>
                    <p className="order-confirmation-hero-detail">{heroDetail}</p>
                    <div className="order-confirmation-code-bar">
                        <div className="order-confirmation-code-meta">
                            <span>{isZh ? '订单号' : 'Order number'}</span>
                            <strong>{order.code}</strong>
                        </div>
                        <button
                            type="button"
                            className="order-confirmation-copy-button"
                            onClick={copyOrderCode}
                        >
                            {copiedOrderCode ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                            <span>
                                {copiedOrderCode
                                    ? isZh
                                        ? '订单号已复制'
                                        : 'Order number copied'
                                    : isZh
                                      ? '复制订单号'
                                      : 'Copy order number'}
                            </span>
                        </button>
                    </div>
                    <ol
                        className="order-confirmation-steps"
                        aria-label={isZh ? '订单处理进度' : 'Order progress'}
                    >
                        {confirmationSteps.map((step, index) => (
                            <li key={step.title} className={`order-confirmation-step is-${step.state}`}>
                                <span className="order-confirmation-step-index" aria-hidden="true">
                                    {step.state === 'done' ? <Check /> : index + 1}
                                </span>
                                <div>
                                    <strong>{step.title}</strong>
                                    <small>{step.detail}</small>
                                </div>
                            </li>
                        ))}
                    </ol>
                </section>
                {!isTestOrder && !isAwaitingManual && hasDigitalItems && (
                    <DigitalReceiptPanel
                        api={api}
                        order={order}
                        language={language}
                        market={market}
                        confirmationToken={confirmationToken}
                    />
                )}
                {!isTestOrder && !isAwaitingManual && (
                    <OrderAdditionalPaymentPanel
                        api={api}
                        order={order}
                        market={market}
                        language={language}
                        confirmationToken={confirmationToken}
                    />
                )}
                <div className="order-confirmation-actions">
                    {isAwaitingManual && (
                        <button
                            type="button"
                            className="primary-action"
                            onClick={() => navigateTo({ name: 'support' })}
                        >
                            <MessageCircle aria-hidden="true" />
                            {isZh ? '联系客服核款' : 'Contact support'}
                        </button>
                    )}
                    <button
                        type="button"
                        className={isAwaitingManual ? 'secondary-action' : 'primary-action'}
                        onClick={() => navigateTo({ name: 'home' })}
                    >
                        <House aria-hidden="true" />
                        {isZh ? '继续购物' : 'Continue shopping'}
                    </button>
                    {customer && (
                        <button
                            type="button"
                            className="secondary-action"
                            onClick={() =>
                                navigateTo({
                                    name: 'orders',
                                    tab:
                                        isTestOrder || isCancelled || isBeingModified
                                            ? undefined
                                            : needsAdditionalPayment || isAwaitingManual
                                              ? 'pending'
                                              : 'shipping',
                                })
                            }
                        >
                            <Package aria-hidden="true" />
                            {isZh ? '查看我的订单' : 'View my orders'}
                        </button>
                    )}
                </div>
            </div>
            <aside className="order-confirmation-summary" aria-label={isZh ? '订单摘要' : 'Order summary'}>
                <header className="order-confirmation-summary-header">
                    <h2>{isZh ? '订单摘要' : 'Order summary'}</h2>
                    {order.totalQuantity > 0 && (
                        <span>{isZh ? `共 ${order.totalQuantity} 件` : `${order.totalQuantity} items`}</span>
                    )}
                </header>
                {order.lines.length > 0 && (
                    <div className="order-confirmation-items">
                        {order.lines.map(line => (
                            <div key={line.id} className="order-confirmation-item">
                                <span>{line.productVariant.name}</span>
                                <small>×{line.quantity}</small>
                                <b>{formatMoney(line.linePriceWithTax, order.currencyCode, locale)}</b>
                            </div>
                        ))}
                    </div>
                )}
                <dl className="price-summary order-confirmation-facts">
                    <div>
                        <dt>{isZh ? '订单号' : 'Order number'}</dt>
                        <dd>{order.code}</dd>
                    </div>
                    <div>
                        <dt>{isZh ? '订单状态' : 'Status'}</dt>
                        <dd>
                            {customerOrderStateLabel(
                                {
                                    state: isTestOrder ? 'TestPaymentSettled' : order.state,
                                    lines: order.lines,
                                },
                                language,
                            )}
                        </dd>
                    </div>
                    {!isTestOrder && order.checkoutShipping && (
                        <div>
                            <dt>{isZh ? '配送时效' : 'Delivery estimate'}</dt>
                            <dd>{shippingEstimate(order, language)}</dd>
                        </div>
                    )}
                    {order.customFields?.deliveryEmail && (
                        <div>
                            <dt>{isZh ? '交付邮箱' : 'Delivery email'}</dt>
                            <dd>{order.customFields.deliveryEmail}</dd>
                        </div>
                    )}
                    <div className="summary-total order-confirmation-total">
                        <dt>
                            {isTestOrder
                                ? isZh
                                    ? '模拟金额'
                                    : 'Simulated total'
                                : isZh
                                  ? '订单金额'
                                  : 'Order total'}
                        </dt>
                        <dd>
                            {usdtReceipt
                                ? `${formatUsdtPaymentAmount(usdtReceipt)} ${usdtReceipt.network}`
                                : formatMoney(order.totalWithTax, order.currencyCode, locale)}
                        </dd>
                    </div>
                </dl>
                <small>
                    {isZh
                        ? '请保留订单号。游客订单只能在有限时间内通过当前链接查看。'
                        : 'Keep your order number. Guest access through this link is available for a limited time.'}
                </small>
            </aside>
        </main>
    );
}

function shippingEstimate(order: Order, language: StorefrontLanguage): string {
    const shipping = order.checkoutShipping;
    if (!shipping) return language === 'zh' ? '无需配送' : 'No delivery required';
    const minimum = shipping.estimateMinDays;
    const maximum = shipping.estimateMaxDays;
    const firstAvailableDay = minimum ?? maximum;
    const estimate =
        firstAvailableDay == null
            ? ''
            : minimum === maximum || maximum == null
              ? language === 'zh'
                  ? `预计 ${firstAvailableDay} 天`
                  : `Estimated ${firstAvailableDay} days`
              : language === 'zh'
                ? `预计 ${firstAvailableDay}–${maximum} 天`
                : `Estimated ${firstAvailableDay}–${maximum} days`;
    return [
        shipping.methodName,
        estimate,
        shipping.freeShippingApplied ? (language === 'zh' ? '免邮' : 'Free') : '',
    ]
        .filter(Boolean)
        .join(' · ');
}

function formatMoney(value: number, currency: string, locale: string): string {
    return formatDisplayMoney(value, currency, locale);
}

function formatSettlementMoney(value: number, currency: string, locale: string): string {
    return new Intl.NumberFormat(locale, {
        style: 'currency',
        currency,
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
    }).format(value / 100);
}

function usdtQuoteDescription(
    quote: StorefrontUsdtCheckoutQuote,
    locale: string,
    language: StorefrontLanguage,
): string {
    const expiry = new Date(quote.expiresAt).toLocaleTimeString(locale, {
        hour: '2-digit',
        minute: '2-digit',
    });
    const rate = `${quote.fiatPerUsdtRate.toFixed(4)} ${quote.fiatCurrencyCode}`;
    return language === 'zh'
        ? `1 USDT = ${rate}，有效至 ${expiry}`
        : `1 USDT = ${rate}, valid until ${expiry}`;
}
