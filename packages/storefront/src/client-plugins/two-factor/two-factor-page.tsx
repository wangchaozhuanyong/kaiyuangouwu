/* eslint-disable import/order, max-len -- Bilingual copy and organizer-owned type imports are intentional. */
import {
    Check,
    ChevronDown,
    CircleHelp,
    ClipboardPaste,
    Clock3,
    Copy,
    Eye,
    EyeOff,
    FolderKey,
    KeyRound,
    LockKeyhole,
    MoreHorizontal,
    Pencil,
    Plus,
    Search,
    ShieldCheck,
    Trash2,
    Upload,
} from 'lucide-react';
import type { FormEvent } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ContentText } from '../../../../storefront-content-plugin/src/shared/content-text';
import type { ActiveCustomer, StorefrontLanguage } from '../../types';
import type { BatchImportErrorCode } from './batch-parser';
import './two-factor-page.css';
import type { TwoFactorAccount } from './types';

import { Sheet } from '../../storefront-ui/page-shell';
import { StandaloneToolHeader } from '../../storefront-ui/standalone-tool-header';

import { isTotpQueryCode, standaloneTotpQueryApi } from '../../api/standalone-totp-query';
import { getAnonymousTwoFactorOwnerId } from './anonymous-owner';
import { MAX_BATCH_CHARACTERS, parseBatchImport } from './batch-parser';
import { formatTotpCode, generateTotp, getTotpSecondsRemaining, normalizeBase32Secret } from './totp';
import { MAX_TWO_FACTOR_ACCOUNTS } from './types';
import { useBrowserVault } from './use-browser-vault';
import { VaultControls } from './vault-controls';

interface TwoFactorPageProps {
    customer: ActiveCustomer | null;
    language: StorefrontLanguage;
    onBack?: () => void;
    onToggleLanguage?: () => void;
    onSignIn: () => void;
    onNotify: (message: string) => void;
    standalone?: boolean;
    standaloneNotice?: string;
}

export function TwoFactorPage(props: Readonly<TwoFactorPageProps>) {
    return <TwoFactorPageSession key={props.customer?.id ?? 'anonymous'} {...props} />;
}

function TwoFactorPageSession({
    customer,
    language,
    onToggleLanguage,
    onNotify,
    standalone,
    standaloneNotice,
}: Readonly<TwoFactorPageProps>) {
    const isZh = language === 'zh';
    const [anonymousOwnerId] = useState(getAnonymousTwoFactorOwnerId);
    const ownerId = customer?.id ?? anonymousOwnerId;
    const sensitiveRevision = useRef(0);
    const lastRemoteStep = useRef<number | null>(null);
    const [now, setNow] = useState(() => Date.now());
    const [codes, setCodes] = useState<Record<string, string>>({});
    const [quickInput, setQuickInput] = useState('');
    const [showQuickSecret, setShowQuickSecret] = useState(false);
    const [quickSecret, setQuickSecret] = useState<string | null>(null);
    const [quickQueryCode, setQuickQueryCode] = useState<string | null>(null);
    const [quickRemoteLabel, setQuickRemoteLabel] = useState<string | null>(null);
    const [quickCode, setQuickCode] = useState<string | null>(null);
    const [quickError, setQuickError] = useState('');
    const [querying, setQuerying] = useState(false);
    const [showQuickDescription, setShowQuickDescription] = useState(false);
    const [showPrivacyDetails, setShowPrivacyDetails] = useState(false);
    const [activeView, setActiveView] = useState<'QUERY' | 'ACCOUNTS'>('QUERY');
    const focusVaultOnOpen = useRef(false);
    const [showAccountForm, setShowAccountForm] = useState(false);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [projectName, setProjectName] = useState('');
    const [accountSecret, setAccountSecret] = useState('');
    const [accountError, setAccountError] = useState('');
    const [showBatchImport, setShowBatchImport] = useState(false);
    const [batchInput, setBatchInput] = useState('');
    const [batchValidated, setBatchValidated] = useState(false);
    const [search, setSearch] = useState('');
    const [revealedIds, setRevealedIds] = useState<Set<string>>(() => new Set());
    const [deletion, setDeletion] = useState<{ id: string; projectName: string } | 'all' | null>(null);
    const [deletionError, setDeletionError] = useState(false);
    const deletionPending = useRef(false);
    const clearSensitiveState = useCallback(() => {
        sensitiveRevision.current++;
        setCodes({});
        setQuickInput('');
        setShowQuickSecret(false);
        setQuickSecret(null);
        setQuickQueryCode(null);
        setQuickRemoteLabel(null);
        lastRemoteStep.current = null;
        setQuickCode(null);
        setQuickError('');
        setQuerying(false);
        setAccountSecret('');
        setProjectName('');
        setBatchInput('');
        setShowBatchImport(false);
        setShowAccountForm(false);
        setEditingId(null);
        setRevealedIds(new Set());
        setSearch('');
        setDeletion(null);
        setDeletionError(false);
    }, []);
    const vault = useBrowserVault(ownerId, clearSensitiveState);
    const { accounts, canWrite: storageAvailable } = vault;
    const accountsLocked = vault.exists && !vault.unlocked;
    useEffect(() => {
        if (activeView !== 'ACCOUNTS' || !focusVaultOnOpen.current) return;
        focusVaultOnOpen.current = false;
        document.querySelector<HTMLInputElement>('.two-factor-vault input[type="password"]')?.focus();
    }, [activeView]);
    const persistAccounts = vault.save;
    useEffect(
        () => () => {
            sensitiveRevision.current++;
        },
        [],
    );
    const secondsRemaining = getTotpSecondsRemaining(now);
    const timeStep = Math.floor(now / 30_000);
    const copy = copyFor(language);
    const batchResult = useMemo(
        () =>
            parseBatchImport(
                batchInput,
                accounts.map(account => account.secret),
                MAX_TWO_FACTOR_ACCOUNTS,
                isZh ? '未命名' : 'Untitled',
            ),
        [accounts, batchInput, isZh],
    );
    const visibleAccounts = useMemo(() => {
        const query = search.trim().toLocaleLowerCase();
        return query
            ? accounts.filter(account => account.projectName.toLocaleLowerCase().includes(query))
            : accounts;
    }, [accounts, search]);

    useEffect(() => {
        const interval = window.setInterval(() => setNow(Date.now()), 1_000);
        return () => window.clearInterval(interval);
    }, []);

    useEffect(() => {
        let active = true;
        void Promise.all(
            accounts.map(
                async account => [account.id, await generateTotp(account.secret, timeStep * 30_000)] as const,
            ),
        )
            .then(entries => {
                if (active) setCodes(Object.fromEntries(entries));
            })
            .catch(() => {
                if (active) setCodes({});
            });
        return () => {
            active = false;
        };
    }, [accounts, timeStep]);

    useEffect(() => {
        if (!quickSecret) return;
        let active = true;
        void generateTotp(quickSecret, timeStep * 30_000)
            .then(code => {
                if (active) setQuickCode(code);
            })
            .catch(() => {
                if (active) setQuickCode(null);
            });
        return () => {
            active = false;
        };
    }, [quickSecret, timeStep]);

    useEffect(() => {
        if (!quickQueryCode) return;
        if (lastRemoteStep.current === timeStep) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        lastRemoteStep.current = timeStep;
        const controller = new AbortController();
        const epoch = sensitiveRevision.current;
        void standaloneTotpQueryApi
            .queryCode(quickQueryCode, controller.signal)
            .then(result => {
                if (controller.signal.aborted || sensitiveRevision.current !== epoch) return;
                if (result.success && result.data?.code) {
                    setQuickCode(result.data.code);
                    setQuickRemoteLabel(result.data.label || null);
                    setQuickError('');
                } else {
                    setQuickCode(null);
                    setQuickRemoteLabel(null);
                    setQuickError(result.message || copy.remoteQueryFailed);
                }
            })
            .catch(() => {
                if (controller.signal.aborted || sensitiveRevision.current !== epoch) return;
                setQuickError(copy.remoteQueryFailed);
            });
        return () => {
            controller.abort();
        };
    }, [quickQueryCode, timeStep, copy.remoteQueryFailed]);

    const queryCode = async (event: FormEvent) => {
        event.preventDefault();
        const epoch = sensitiveRevision.current;
        const trimmed = quickInput.trim();
        setQuerying(true);
        setQuickError('');
        try {
            if (isTotpQueryCode(trimmed)) {
                setQuickSecret(null);
                const result = await standaloneTotpQueryApi.queryCode(trimmed);
                if (sensitiveRevision.current !== epoch) return;
                if (!result.success || !result.data?.code) {
                    setQuickQueryCode(null);
                    setQuickRemoteLabel(null);
                    lastRemoteStep.current = null;
                    setQuickCode(null);
                    setQuickError(result.message || copy.remoteQueryFailed);
                    return;
                }
                const currentNow = Date.now();
                lastRemoteStep.current = Math.floor(currentNow / 30_000);
                setQuickQueryCode(trimmed);
                setQuickRemoteLabel(result.data.label || null);
                setQuickCode(result.data.code);
                setNow(currentNow);
                return;
            }
            const secret = normalizeBase32Secret(quickInput);
            setQuickQueryCode(null);
            setQuickRemoteLabel(null);
            lastRemoteStep.current = null;
            setQuickSecret(secret);
            const code = await generateTotp(secret);
            if (sensitiveRevision.current !== epoch) return;
            setQuickCode(code);
            setNow(Date.now());
        } catch {
            if (sensitiveRevision.current !== epoch) return;
            setQuickSecret(null);
            setQuickQueryCode(null);
            setQuickRemoteLabel(null);
            lastRemoteStep.current = null;
            setQuickCode(null);
            setQuickError(isTotpQueryCode(trimmed) ? copy.remoteQueryFailed : copy.invalidSecret);
        } finally {
            if (sensitiveRevision.current === epoch) setQuerying(false);
        }
    };

    const pasteSecret = async () => {
        const epoch = sensitiveRevision.current;
        try {
            const value = await navigator.clipboard.readText();
            if (sensitiveRevision.current !== epoch) return;
            if (value.length > 1024) throw new Error('too large');
            if (!value.trim()) throw new Error('empty');
            setQuickInput(value.trim());
            setQuickSecret(null);
            setQuickQueryCode(null);
            setQuickRemoteLabel(null);
            lastRemoteStep.current = null;
            setQuickCode(null);
            setQuickError('');
        } catch {
            onNotify(copy.pasteFailed);
        }
    };

    const copyCode = async (code: string, successMessage: string = copy.copied): Promise<boolean> => {
        try {
            await navigator.clipboard.writeText(code);
            onNotify(successMessage);
            return true;
        } catch {
            onNotify(copy.copyFailed);
            return false;
        }
    };

    const openAccountForm = (account?: TwoFactorAccount, defaultSecret = '') => {
        setActiveView('ACCOUNTS');
        setEditingId(account?.id ?? null);
        setProjectName(account?.projectName ?? '');
        setAccountSecret(account?.secret ?? defaultSecret);
        setAccountError('');
        setShowAccountForm(true);
    };

    const saveAccount = async (event: FormEvent) => {
        event.preventDefault();
        const name = projectName.trim();
        if (!name) {
            setAccountError(copy.projectRequired);
            return;
        }
        if (name.length > 80) {
            setAccountError(copy.projectTooLong);
            return;
        }
        let secret: string;
        try {
            secret = normalizeBase32Secret(accountSecret);
        } catch {
            setAccountError(copy.invalidSecret);
            return;
        }
        if (accounts.some(account => account.secret === secret && account.id !== editingId)) {
            setAccountError(copy.duplicateSecret);
            return;
        }
        if (!editingId && accounts.length >= MAX_TWO_FACTOR_ACCOUNTS) {
            setAccountError(copy.accountLimit);
            return;
        }
        const nextAccounts = editingId
            ? accounts.map(account =>
                  account.id === editingId ? { ...account, projectName: name, secret } : account,
              )
            : [
                  ...accounts,
                  {
                      id: createAccountId(),
                      projectName: name,
                      secret,
                      createdAt: new Date().toISOString(),
                      lastUsedAt: null,
                  },
              ];
        if (!(await persistAccounts(nextAccounts))) return;
        setShowAccountForm(false);
        setAccountSecret('');
        setProjectName('');
        setEditingId(null);
        onNotify(editingId ? copy.accountUpdated : copy.accountAdded);
    };

    const importAccounts = async () => {
        setBatchValidated(true);
        if (batchResult.errors.length || !batchResult.accounts.length) return;
        const createdAt = new Date().toISOString();
        const nextAccounts = [
            ...accounts,
            ...batchResult.accounts.map(account => ({
                id: createAccountId(),
                projectName: account.projectName,
                secret: account.secret,
                createdAt,
                lastUsedAt: null,
            })),
        ];
        if (!(await persistAccounts(nextAccounts))) return;
        setBatchInput('');
        setBatchValidated(false);
        setShowBatchImport(false);
        onNotify(copy.accountsImported);
    };

    const confirmDeletion = async () => {
        if (!deletion || !storageAvailable || deletionPending.current) return;
        const epoch = sensitiveRevision.current;
        deletionPending.current = true;
        setDeletionError(false);
        try {
            const next = deletion === 'all' ? [] : accounts.filter(item => item.id !== deletion.id);
            if (!(await persistAccounts(next))) {
                if (sensitiveRevision.current === epoch) setDeletionError(true);
                return;
            }
            if (sensitiveRevision.current !== epoch) return;
            setDeletion(null);
            setCodes({});
            setRevealedIds(new Set());
            onNotify(deletion === 'all' ? copy.accountsCleared : copy.accountDeleted);
        } finally {
            deletionPending.current = false;
        }
    };

    const copyAccountCode = async (account: TwoFactorAccount) => {
        const epoch = sensitiveRevision.current;
        const code = codes[account.id];
        if (!code || !(await copyCode(code))) return;
        if (sensitiveRevision.current !== epoch) return;
        await persistAccounts(
            accounts.map(item =>
                item.id === account.id ? { ...item, lastUsedAt: new Date().toISOString() } : item,
            ),
        );
    };

    return (
        <main
            className={
                standalone
                    ? 'page subpage standalone-tool-page two-factor-page'
                    : 'page subpage two-factor-page'
            }
        >
            <StandaloneToolHeader
                icon={<KeyRound />}
                title={copy.title}
                subtitle={
                    isZh
                        ? '密钥不上传，在当前浏览器本地生成'
                        : 'Generate codes locally without uploading secrets'
                }
                language={language}
                onToggleLanguage={onToggleLanguage}
                actions={
                    <>
                        <span
                            className="standalone-masthead-pill"
                            aria-label={isZh ? '每 30 秒刷新' : '30s interval'}
                        >
                            <Clock3 aria-hidden="true" />
                            30s
                        </span>
                        <button
                            type="button"
                            className="standalone-masthead-btn"
                            onClick={() => {
                                setShowQuickDescription(true);
                                document
                                    .getElementById('two-factor-help')
                                    ?.scrollIntoView({ block: 'nearest' });
                            }}
                        >
                            <CircleHelp aria-hidden="true" />
                            <span>{isZh ? '使用说明' : 'Help'}</span>
                        </button>
                    </>
                }
            />
            {standaloneNotice && (
                <div className="standalone-tool-notice" role="status">
                    {standaloneNotice}
                </div>
            )}
            <div
                className="desktop-two-factor-content two-factor-workspace"
                data-view={activeView.toLowerCase()}
            >
                <div
                    className="two-factor-view-tabs"
                    role="tablist"
                    aria-label={isZh ? '2FA 工具页面' : '2FA tool views'}
                    onKeyDown={event => {
                        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                        event.preventDefault();
                        const next =
                            event.key === 'Home'
                                ? 'QUERY'
                                : event.key === 'End'
                                  ? 'ACCOUNTS'
                                  : activeView === 'QUERY'
                                    ? 'ACCOUNTS'
                                    : 'QUERY';
                        setActiveView(next);
                        document.getElementById(`two-factor-${next.toLowerCase()}-tab`)?.focus();
                    }}
                >
                    {(['QUERY', 'ACCOUNTS'] as const).map(view => (
                        <button
                            key={view}
                            type="button"
                            role="tab"
                            id={`two-factor-${view.toLowerCase()}-tab`}
                            aria-controls={`two-factor-${view.toLowerCase()}-panel`}
                            aria-selected={activeView === view}
                            tabIndex={activeView === view ? 0 : -1}
                            onClick={() => setActiveView(view)}
                        >
                            {view === 'QUERY' ? copy.quickQuery : copy.savedAccounts}
                        </button>
                    ))}
                </div>
                <section
                    className="two-factor-query"
                    id="two-factor-query-panel"
                    role="tabpanel"
                    aria-labelledby="two-factor-query-tab"
                >
                    <h2>{copy.quickQuery}</h2>
                    <p className="two-factor-intro">
                        {isZh
                            ? '粘贴密钥，即可在本机生成动态码。'
                            : 'Paste a secret to generate a code locally.'}
                    </p>
                    <form className="two-factor-quick-form" onSubmit={event => void queryCode(event)}>
                        <label htmlFor="storefront-two-factor-secret">{copy.secret}</label>
                        <div className="two-factor-secret-field">
                            <input
                                id="storefront-two-factor-secret"
                                className={`${inputClass} [font-family:var(--font-code)]`}
                                type={showQuickSecret ? 'text' : 'password'}
                                maxLength={1024}
                                autoComplete="off"
                                spellCheck={false}
                                value={quickInput}
                                placeholder={standalone ? 'Base32' : copy.secretPlaceholder}
                                onChange={event => {
                                    setQuickInput(event.target.value);
                                    setQuickSecret(null);
                                    setQuickQueryCode(null);
                                    setQuickRemoteLabel(null);
                                    lastRemoteStep.current = null;
                                    setQuickCode(null);
                                    setQuickError('');
                                }}
                            />
                            <div className="two-factor-secret-actions">
                                <button
                                    className="two-factor-paste"
                                    type="button"
                                    onClick={() => void pasteSecret()}
                                >
                                    <ClipboardPaste className="size-4" aria-hidden="true" />
                                    {copy.paste}
                                </button>
                                <button
                                    type="button"
                                    disabled={!quickInput}
                                    onClick={() => {
                                        sensitiveRevision.current++;
                                        setQuickInput('');
                                        setShowQuickSecret(false);
                                        setQuickSecret(null);
                                        setQuickQueryCode(null);
                                        setQuickRemoteLabel(null);
                                        lastRemoteStep.current = null;
                                        setQuickCode(null);
                                        setQuickError('');
                                        setQuerying(false);
                                        document.getElementById('storefront-two-factor-secret')?.focus();
                                    }}
                                >
                                    <Trash2 className="size-4" aria-hidden="true" />
                                    {copy.clearSecret}
                                </button>
                                <button
                                    type="button"
                                    aria-label={copy.copySecret}
                                    disabled={!quickInput.trim()}
                                    onClick={() => void copyCode(quickInput, copy.secretCopied)}
                                >
                                    <Copy className="size-4" aria-hidden="true" />
                                    {copy.copySecret}
                                </button>
                                <button
                                    type="button"
                                    className="two-factor-reveal"
                                    aria-controls="storefront-two-factor-secret"
                                    aria-label={showQuickSecret ? copy.hide : copy.reveal}
                                    aria-pressed={showQuickSecret}
                                    disabled={!quickInput}
                                    onClick={() => setShowQuickSecret(value => !value)}
                                >
                                    {showQuickSecret ? (
                                        <EyeOff className="size-4" aria-hidden="true" />
                                    ) : (
                                        <Eye className="size-4" aria-hidden="true" />
                                    )}
                                    <span className="sr-only">
                                        {showQuickSecret ? copy.hideValue : copy.showValue}
                                    </span>
                                </button>
                            </div>
                        </div>
                        {quickError ? (
                            <p className="m-0 type-body weight-semibold text-[var(--danger)]" role="alert">
                                {quickError}
                            </p>
                        ) : null}
                        <button
                            className={primaryButtonClass}
                            type="submit"
                            disabled={!quickInput.trim() || querying}
                        >
                            <Search className="size-4" aria-hidden="true" />
                            {querying ? copy.querying : copy.query}
                        </button>
                    </form>

                    {quickCode ? (
                        <div className="two-factor-query-result mt-6" aria-live="polite">
                            <div className="flex flex-wrap items-center justify-between gap-4">
                                <div>
                                    <small className="weight-bold text-[var(--muted)]">
                                        {quickRemoteLabel
                                            ? `${copy.currentCode} · ${quickRemoteLabel}`
                                            : copy.currentCode}
                                    </small>
                                    <p className="two-factor-code mb-0 mt-1">{formatTotpCode(quickCode)}</p>
                                </div>
                                <div className="flex flex-wrap gap-2">
                                    <button
                                        className={secondaryButtonClass}
                                        type="button"
                                        onClick={() => void copyCode(quickCode)}
                                    >
                                        <Copy className="size-4" aria-hidden="true" />
                                        {copy.copy}
                                    </button>
                                </div>
                            </div>
                            <Countdown seconds={secondsRemaining} label={copy.seconds} />
                        </div>
                    ) : null}
                    {quickCode && quickSecret && !accountsLocked ? (
                        <button
                            className="two-factor-save"
                            type="button"
                            disabled={!storageAvailable}
                            onClick={() => quickSecret && openAccountForm(undefined, quickSecret)}
                        >
                            <Plus aria-hidden="true" />
                            {copy.save}
                        </button>
                    ) : null}
                    {accountsLocked ? (
                        <div className="two-factor-lock-notice">
                            <LockKeyhole className="size-4" aria-hidden="true" />
                            <span>{isZh ? '已保存账号处于锁定状态' : 'Saved accounts are locked'}</span>
                            <button
                                type="button"
                                onClick={() => {
                                    if (activeView === 'ACCOUNTS') {
                                        document
                                            .querySelector<HTMLInputElement>(
                                                '.two-factor-vault input[type="password"]',
                                            )
                                            ?.focus();
                                        return;
                                    }
                                    focusVaultOnOpen.current = true;
                                    setActiveView('ACCOUNTS');
                                }}
                            >
                                {isZh ? '去解锁' : 'Unlock'}
                            </button>
                        </div>
                    ) : null}
                </section>

                <aside className="two-factor-privacy" id="two-factor-help">
                    <button
                        className={descriptionToggleClass}
                        type="button"
                        aria-expanded={showQuickDescription}
                        aria-controls="storefront-two-factor-query-description"
                        onClick={() => setShowQuickDescription(value => !value)}
                    >
                        {showQuickDescription ? copy.hideDescription : copy.viewDescription}
                        <ChevronDown
                            className={`size-4 ${showQuickDescription ? 'rotate-180' : ''}`}
                            aria-hidden="true"
                        />
                    </button>
                    {showQuickDescription ? (
                        <ContentText
                            id="storefront-two-factor-query-description"
                            className="two-factor-intro"
                        >
                            {copy.description}
                        </ContentText>
                    ) : null}
                    <button
                        className="flex min-h-11 w-full items-center justify-between gap-3 rounded-[var(--skin-control-radius,10px)] text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)]"
                        type="button"
                        aria-expanded={showPrivacyDetails}
                        aria-controls="storefront-two-factor-privacy-details"
                        onClick={() => setShowPrivacyDetails(value => !value)}
                    >
                        <span className="flex items-center gap-2">
                            <ShieldCheck className="size-5 text-[var(--muted)]" aria-hidden="true" />
                            <span className="type-card weight-bold text-[var(--text)]">
                                {copy.privacyTitle}
                            </span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1 type-body text-[var(--muted)]">
                            {showPrivacyDetails ? copy.collapse : copy.expand}
                            <ChevronDown
                                className={`size-4 transition-transform ${showPrivacyDetails ? 'rotate-180' : ''}`}
                                aria-hidden="true"
                            />
                        </span>
                    </button>
                    {showPrivacyDetails ? (
                        <div id="storefront-two-factor-privacy-details">
                            <ul className="mb-0 mt-4 grid gap-3 p-0 type-body [line-height:var(--line-height-body)] text-[var(--muted)]">
                                {[
                                    copy.noDatabase,
                                    copy.noUpload,
                                    copy.localGeneration,
                                    vault.exists
                                        ? isZh
                                            ? '已启用本地加密保存（AES-GCM）'
                                            : 'Encrypted saving is active (AES-GCM)'
                                        : copy.persistentLocal,
                                ].map(item => (
                                    <li className="flex list-none items-start gap-2" key={item}>
                                        <Check
                                            className="mt-0.5 size-4 shrink-0 text-[var(--success)]"
                                            aria-hidden="true"
                                        />
                                        {item}
                                    </li>
                                ))}
                            </ul>
                            <p className="mb-0 mt-4 type-helper [line-height:var(--line-height-body)] text-[var(--warning)]">
                                <LockKeyhole
                                    className="mr-1 inline size-4 align-text-bottom"
                                    aria-hidden="true"
                                />
                                {vault.exists
                                    ? isZh
                                        ? '已启用加密保存，锁定或离开页面后需口令解锁。请下载加密备份防丢。解锁期间仍应防范恶意脚本和浏览器扩展，仅在可信设备上使用。'
                                        : 'Encrypted saving is active. Passphrase is required after idle or leaving. Download an encrypted backup. Malicious scripts or extensions can still read data while unlocked. Use a trusted device.'
                                    : copy.publicDevice}
                            </p>
                        </div>
                    ) : null}
                </aside>

                <section
                    className="two-factor-accounts"
                    id="two-factor-accounts-panel"
                    role="tabpanel"
                    aria-labelledby="two-factor-accounts-tab"
                >
                    <div className="flex flex-wrap items-center justify-between gap-2 sm:gap-3">
                        <div className="min-w-0">
                            <h2 className="m-0 type-card sm:type-section max-[350px]:type-body weight-bold text-[var(--text)] whitespace-nowrap">
                                {copy.accountList}
                            </h2>
                            {!accountsLocked ? (
                                <p className="mb-0 mt-0.5 sm:mt-1 type-helper weight-semibold text-[var(--muted)] whitespace-nowrap">
                                    {accounts.length} / {MAX_TWO_FACTOR_ACCOUNTS}
                                </p>
                            ) : null}
                        </div>
                        {!accountsLocked ? (
                            <div className="ml-auto flex shrink-0 items-center gap-1.5 sm:gap-2">
                                <button
                                    className={headerSecondaryButtonClass}
                                    type="button"
                                    disabled={!storageAvailable}
                                    onClick={() => setShowBatchImport(value => !value)}
                                >
                                    <Upload className="size-3.5 sm:size-4 shrink-0" aria-hidden="true" />
                                    {copy.batchImport}
                                </button>
                                <button
                                    className={headerPrimaryButtonClass}
                                    type="button"
                                    disabled={!storageAvailable}
                                    onClick={() => openAccountForm()}
                                >
                                    <Plus className="size-3.5 sm:size-4 shrink-0" aria-hidden="true" />
                                    {copy.addAccount}
                                </button>
                            </div>
                        ) : null}
                    </div>

                    <VaultControls
                        key={`${ownerId}-${vault.unlocked}-${vault.exists}-${sensitiveRevision.current}`}
                        vault={vault}
                        isZh={isZh}
                        standalone={standalone}
                    />
                    {!accountsLocked ? (
                        <>
                            {showAccountForm ? (
                                <form
                                    className="two-factor-account-form mt-6 grid gap-3 md:grid-cols-2"
                                    onSubmit={event => void saveAccount(event)}
                                >
                                    <label className="grid gap-1.5 type-body weight-bold text-[var(--text)]">
                                        {copy.projectName}
                                        <input
                                            className={inputClass}
                                            maxLength={80}
                                            value={projectName}
                                            onChange={event => setProjectName(event.target.value)}
                                        />
                                    </label>
                                    <label className="grid gap-1.5 type-body weight-bold text-[var(--text)]">
                                        {copy.secret}
                                        <input
                                            className={`${inputClass} [font-family:var(--font-code)]`}
                                            type="password"
                                            maxLength={1024}
                                            autoComplete="off"
                                            spellCheck={false}
                                            value={accountSecret}
                                            onChange={event => setAccountSecret(event.target.value)}
                                        />
                                    </label>
                                    {accountError ? (
                                        <p
                                            className="m-0 type-body weight-semibold text-[var(--danger)] md:col-span-2"
                                            role="alert"
                                        >
                                            {accountError}
                                        </p>
                                    ) : null}
                                    <div className="flex flex-wrap gap-2 md:col-span-2">
                                        <button className={primaryButtonClass} type="submit">
                                            {editingId ? copy.update : copy.addAccount}
                                        </button>
                                        <button
                                            className={secondaryButtonClass}
                                            type="button"
                                            onClick={() => {
                                                setShowAccountForm(false);
                                                setAccountSecret('');
                                                setProjectName('');
                                            }}
                                        >
                                            {copy.cancel}
                                        </button>
                                    </div>
                                </form>
                            ) : null}

                            {showBatchImport ? (
                                <div className="two-factor-batch-form mt-6">
                                    <label
                                        className="grid gap-1.5 type-body weight-bold text-[var(--text)]"
                                        htmlFor="storefront-two-factor-batch"
                                    >
                                        {copy.batchFormat}
                                        <textarea
                                            id="storefront-two-factor-batch"
                                            className={`${inputClass} min-h-36 resize-y [font-family:var(--font-code)]`}
                                            maxLength={MAX_BATCH_CHARACTERS}
                                            autoComplete="off"
                                            spellCheck={false}
                                            value={batchInput}
                                            placeholder={copy.batchPlaceholder}
                                            onChange={event => {
                                                setBatchInput(event.target.value);
                                                setBatchValidated(false);
                                            }}
                                        />
                                    </label>
                                    <div className="mt-3 flex flex-wrap items-center gap-2 type-helper weight-bold">
                                        <span className="text-[var(--success)]">
                                            {copy.validRows}: {batchResult.accounts.length}
                                        </span>
                                        <span className="text-[var(--danger)]">
                                            {copy.invalidRows}: {batchResult.errors.length}
                                        </span>
                                    </div>
                                    {batchValidated && batchResult.errors.length ? (
                                        <ul
                                            className="mb-0 mt-3 max-h-36 overflow-y-auto pl-5 type-body text-[var(--danger)]"
                                            role="alert"
                                        >
                                            {batchResult.errors.map(error => (
                                                <li key={`${error.lineNumber}-${error.code}`}>
                                                    {copy.line} {error.lineNumber}:{' '}
                                                    {batchErrorLabel(error.code, copy)}
                                                </li>
                                            ))}
                                        </ul>
                                    ) : null}
                                    <div className="mt-3 flex flex-wrap gap-2">
                                        <button
                                            className={primaryButtonClass}
                                            type="button"
                                            disabled={!batchInput.trim()}
                                            onClick={() => void importAccounts()}
                                        >
                                            {copy.importAccounts}
                                        </button>
                                        <button
                                            className={secondaryButtonClass}
                                            type="button"
                                            onClick={() => {
                                                setShowBatchImport(false);
                                                setBatchInput('');
                                            }}
                                        >
                                            {copy.cancel}
                                        </button>
                                    </div>
                                </div>
                            ) : null}

                            {accounts.length ? (
                                <div className="mt-5 flex flex-wrap items-center gap-2">
                                    <label className="relative min-w-0 flex-1" aria-label={copy.search}>
                                        <Search
                                            className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[var(--muted)]"
                                            aria-hidden="true"
                                        />
                                        <input
                                            className={`${inputClass} pl-9`}
                                            value={search}
                                            placeholder={copy.search}
                                            onChange={event => setSearch(event.target.value)}
                                        />
                                    </label>
                                    <button
                                        className={`${secondaryButtonClass} text-[var(--danger)]`}
                                        type="button"
                                        disabled={!storageAvailable}
                                        onClick={() => {
                                            setDeletionError(false);
                                            setDeletion('all');
                                        }}
                                    >
                                        <Trash2 className="size-4" />
                                        {copy.clearAll}
                                    </button>
                                </div>
                            ) : null}

                            {!accounts.length ? (
                                <div className="two-factor-empty mt-5 grid place-items-center py-6 text-center">
                                    {standalone && <FolderKey aria-hidden="true" />}
                                    <div>
                                        <strong className="mt-3 block text-[var(--text)]">
                                            {copy.emptyTitle}
                                        </strong>
                                        <p className="mb-0 mt-1 type-body text-[var(--muted)]">
                                            {copy.emptyDescription}
                                        </p>
                                    </div>
                                </div>
                            ) : !visibleAccounts.length ? (
                                <p className="two-factor-empty mt-5 py-8 text-center type-body text-[var(--muted)]">
                                    {copy.noSearchResults}
                                </p>
                            ) : (
                                <div className="two-factor-account-grid mt-4 grid grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))] gap-3">
                                    {visibleAccounts.map(account => {
                                        const revealed = revealedIds.has(account.id);
                                        const code = codes[account.id];
                                        return (
                                            <article
                                                className="two-factor-account min-w-0 py-4"
                                                key={account.id}
                                            >
                                                <div className="flex min-h-9 items-center gap-2">
                                                    <div className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden">
                                                        <h3
                                                            className="m-0 max-w-[45%] shrink-0 truncate type-body weight-bold text-[var(--text)]"
                                                            title={account.projectName}
                                                        >
                                                            {account.projectName}
                                                        </h3>
                                                        <code className="min-w-0 truncate type-meta text-[var(--muted)]">
                                                            {maskSecret(account.secret)}
                                                        </code>
                                                    </div>
                                                    <AccountMoreMenu
                                                        account={account}
                                                        copy={copy}
                                                        now={now}
                                                        revealed={revealed}
                                                        onToggleSecret={() =>
                                                            setRevealedIds(current =>
                                                                toggleSetValue(current, account.id),
                                                            )
                                                        }
                                                        onEdit={() => openAccountForm(account)}
                                                        onDelete={() => {
                                                            setDeletionError(false);
                                                            setDeletion({
                                                                id: account.id,
                                                                projectName: account.projectName,
                                                            });
                                                        }}
                                                    />
                                                </div>
                                                <div className="two-factor-account-code mt-2 flex min-h-12 items-center gap-2">
                                                    <div className="min-w-[6.9rem] shrink-0">
                                                        <span className="sr-only">{copy.dynamicCode}</span>
                                                        <p className="m-0 whitespace-nowrap [font-family:var(--font-code)] type-code weight-bold  [letter-spacing:var(--tracking-code)] text-[var(--text)] tabular-nums">
                                                            {code ? formatTotpCode(code) : '--- ---'}
                                                        </p>
                                                    </div>
                                                    <CompactCountdown
                                                        seconds={secondsRemaining}
                                                        label={copy.seconds}
                                                    />
                                                    <button
                                                        className="inline-flex min-h-11 shrink-0 items-center justify-center gap-1.5 rounded-[var(--skin-control-radius,10px)] bg-[var(--control-surface,var(--soft))] px-2 type-helper weight-bold text-[var(--text)] transition-colors hover:bg-[var(--control-surface-hover,var(--accent-soft))] disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)]"
                                                        type="button"
                                                        disabled={!code}
                                                        onClick={() => void copyAccountCode(account)}
                                                    >
                                                        <Copy className="size-4" aria-hidden="true" />
                                                        {copy.copy}
                                                    </button>
                                                </div>
                                            </article>
                                        );
                                    })}
                                </div>
                            )}
                        </>
                    ) : null}
                </section>
            </div>
            {deletion ? (
                <Sheet
                    title={deletion === 'all' ? copy.clearAll : copy.delete}
                    language={language}
                    initialFocus="dialog"
                    onClose={() => {
                        if (!deletionPending.current) setDeletion(null);
                    }}
                >
                    <div className="p-4">
                        <p>{deletion === 'all' ? copy.clearConfirm : copy.deleteConfirm}</p>
                        {deletion !== 'all' && (
                            <p className="break-words weight-bold">{deletion.projectName}</p>
                        )}
                        {deletionError && (
                            <p role="alert" className="type-body text-[var(--danger)]">
                                {copy.deleteFailed}
                            </p>
                        )}
                        <div className="mt-4 flex justify-end gap-2">
                            <button
                                type="button"
                                className={secondaryButtonClass}
                                disabled={vault.busy}
                                onClick={() => setDeletion(null)}
                            >
                                {copy.cancel}
                            </button>
                            <button
                                type="button"
                                className={`${secondaryButtonClass} text-[var(--danger)]`}
                                disabled={!storageAvailable}
                                onClick={() => void confirmDeletion()}
                            >
                                {vault.busy ? copy.deleting : copy.confirmDelete}
                            </button>
                        </div>
                    </div>
                </Sheet>
            ) : null}
        </main>
    );
}

const inputClass =
    'min-h-11 w-full rounded-[var(--skin-control-radius,10px)] border border-transparent bg-[var(--soft)] px-3 py-2 type-input outline-none transition focus:border-[var(--focus)] focus:ring-4 focus:ring-[var(--accent-soft)]';
const primaryButtonClass =
    'inline-flex min-h-11 items-center justify-center gap-2 rounded-[var(--skin-control-radius,10px)] bg-[var(--accent)] px-4 type-body weight-bold text-[var(--accent-foreground)] transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)]';
const secondaryButtonClass =
    'inline-flex min-h-11 items-center justify-center gap-2 rounded-[var(--skin-control-radius,10px)] border-0 bg-[var(--control-surface,var(--soft))] px-3 type-body weight-bold text-[var(--text)] transition-colors hover:bg-[var(--control-surface-hover,var(--accent-soft))] disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)]';
const headerPrimaryButtonClass =
    'inline-flex min-h-11 items-center justify-center gap-1 sm:gap-1.5 rounded-[var(--skin-control-radius,10px)] bg-[var(--accent-soft)] px-2.5 sm:px-3.5 max-[350px]:px-2 type-helper sm:type-body max-[350px]:type-meta weight-bold text-[var(--accent-ink)] transition-colors hover:bg-[var(--control-surface-hover,var(--accent-soft))] shrink-0 whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)]';
const headerSecondaryButtonClass =
    'inline-flex min-h-11 items-center justify-center gap-1 sm:gap-1.5 rounded-[var(--skin-control-radius,10px)] border-0 bg-transparent px-2.5 sm:px-3 max-[350px]:px-2 type-helper sm:type-body max-[350px]:type-meta weight-bold text-[var(--muted)] transition-colors hover:bg-[var(--control-surface-hover,var(--accent-soft))] shrink-0 whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)]';
const iconButtonClass =
    'inline-grid size-10 shrink-0 place-items-center rounded-[var(--skin-control-radius,10px)] border border-[var(--line)] bg-[var(--surface)] text-[var(--muted)] transition hover:bg-[var(--soft)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)] focus-visible:ring-offset-1';
const descriptionToggleClass =
    'inline-flex min-h-11 shrink-0 items-center gap-1 rounded-[var(--skin-control-radius,10px)] px-2 py-1 type-body weight-bold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-soft)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)]';

function Countdown({ seconds, label }: Readonly<{ seconds: number; label: string }>) {
    return (
        <div className="mt-3 flex items-center gap-2 type-helper weight-bold text-[var(--muted)]">
            <Clock3 className="size-4" aria-hidden="true" />
            <span className="min-w-10 [font-family:var(--font-code)]">
                {seconds} {label}
            </span>
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--skin-divider,var(--line))]">
                <div
                    className="h-full rounded-full bg-[var(--success)] transition-[width] duration-300"
                    style={{ width: `${(seconds / 30) * 100}%` }}
                />
            </div>
        </div>
    );
}

function CompactCountdown({ seconds, label }: Readonly<{ seconds: number; label: string }>) {
    return (
        <div className="min-w-0 flex-1" aria-label={`${seconds} ${label}`}>
            <div className="flex items-center gap-1 type-meta weight-bold text-[var(--muted)]">
                <Clock3 className="size-3.5" aria-hidden="true" />
                <span className="whitespace-nowrap [font-family:var(--font-code)] tabular-nums">
                    {seconds} {label}
                </span>
            </div>
            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-[var(--skin-divider,var(--line))]">
                <div
                    className="h-full rounded-full bg-[var(--success)] transition-[width] duration-300"
                    style={{ width: `${(seconds / 30) * 100}%` }}
                />
            </div>
        </div>
    );
}

interface AccountMoreMenuProps {
    account: TwoFactorAccount;
    copy: Copy;
    now: number;
    revealed: boolean;
    onToggleSecret: () => void;
    onEdit: () => void;
    onDelete: () => void;
}

function AccountMoreMenu({
    account,
    copy,
    now,
    revealed,
    onToggleSecret,
    onEdit,
    onDelete,
}: Readonly<AccountMoreMenuProps>) {
    const [open, setOpen] = useState(false);
    const containerRef = useRef<HTMLDivElement>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        if (!open) return;
        const closeOnOutsideClick = (event: PointerEvent) => {
            if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
        };
        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            setOpen(false);
            triggerRef.current?.focus();
        };
        document.addEventListener('pointerdown', closeOnOutsideClick);
        document.addEventListener('keydown', closeOnEscape);
        return () => {
            document.removeEventListener('pointerdown', closeOnOutsideClick);
            document.removeEventListener('keydown', closeOnEscape);
        };
    }, [open]);

    return (
        <div className={`relative shrink-0 ${open ? 'z-[30]' : ''}`} ref={containerRef}>
            <button
                ref={triggerRef}
                className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-[var(--skin-control-radius,10px)] px-2 type-helper weight-bold text-[var(--muted)] transition hover:bg-[var(--soft)] hover:text-[var(--text)] active:translate-y-px focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)]"
                type="button"
                aria-label={`${account.projectName} ${copy.moreActions}`}
                aria-haspopup="dialog"
                aria-expanded={open}
                onClick={() => setOpen(value => !value)}
            >
                <MoreHorizontal className="size-4" aria-hidden="true" />
                {copy.more}
            </button>
            {open ? (
                <div
                    className="two-factor-account-menu absolute right-0 top-full mt-2 w-64 max-w-[calc(100vw-3.5rem)] overflow-hidden rounded-[var(--skin-control-radius,10px)] bg-[var(--surface)] text-left text-[var(--text)] shadow-[var(--skin-card-shadow)]"
                    role="dialog"
                    aria-label={`${account.projectName} ${copy.moreActions}`}
                >
                    <div className="p-3">
                        <span className="type-meta weight-bold text-[var(--muted)]">{copy.secret}</span>
                        <code
                            className="mt-1 block break-all py-1.5 type-helper text-[var(--text)]"
                            aria-live="polite"
                        >
                            {revealed ? account.secret : maskSecret(account.secret)}
                        </code>
                        <p className="mb-0 mt-2 type-helper text-[var(--muted)]">
                            {copy.recentUse}: {formatRecentUse(account.lastUsedAt, now, copy)}
                        </p>
                    </div>
                    <div className="grid gap-1 p-1.5">
                        <button className={moreMenuButtonClass} type="button" onClick={onToggleSecret}>
                            {revealed ? (
                                <EyeOff className="size-4" aria-hidden="true" />
                            ) : (
                                <Eye className="size-4" aria-hidden="true" />
                            )}
                            {revealed ? copy.hide : copy.reveal}
                        </button>
                        <button
                            className={moreMenuButtonClass}
                            type="button"
                            onClick={() => {
                                setOpen(false);
                                onEdit();
                            }}
                        >
                            <Pencil className="size-4" aria-hidden="true" />
                            {copy.edit}
                        </button>
                        <button
                            className={`${moreMenuButtonClass} text-[var(--danger)]`}
                            type="button"
                            onClick={() => {
                                setOpen(false);
                                onDelete();
                            }}
                        >
                            <Trash2 className="size-4" aria-hidden="true" />
                            {copy.delete}
                        </button>
                    </div>
                </div>
            ) : null}
        </div>
    );
}

const moreMenuButtonClass = [
    'flex min-h-11 w-full items-center gap-2 rounded-[var(--skin-control-radius,10px)] px-3 text-left type-body weight-bold',
    'transition hover:bg-[var(--soft)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--focus)]',
].join(' ');

function toggleSetValue(current: Set<string>, value: string): Set<string> {
    const next = new Set(current);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    return next;
}

function createAccountId(): string {
    return (
        globalThis.crypto?.randomUUID?.() ?? `two-factor-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
}

function maskSecret(secret: string): string {
    return secret.length <= 8 ? '•••• ••••' : `${secret.slice(0, 4)} •••• •••• ${secret.slice(-4)}`;
}

type Copy = ReturnType<typeof copyFor>;

function formatRecentUse(value: string | null, now: number, copy: Copy): string {
    if (!value) return copy.neverUsed;
    const minutes = Math.floor(Math.max(0, now - new Date(value).getTime()) / 60_000);
    if (minutes < 1) return copy.justNow;
    if (minutes < 60) return `${minutes} ${copy.minutesAgo}`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} ${copy.hoursAgo}`;
    return `${Math.floor(hours / 24)} ${copy.daysAgo}`;
}

function batchErrorLabel(code: BatchImportErrorCode, copy: Copy): string {
    return {
        MISSING_NAME: copy.projectRequired,
        MISSING_SECRET: copy.secretRequired,
        INVALID_SECRET: copy.invalidSecret,
        DUPLICATE_SECRET: copy.duplicateSecret,
        LIMIT_REACHED: copy.accountLimit,
        INPUT_TOO_LARGE: copy.inputTooLarge,
    }[code];
}

function copyFor(language: StorefrontLanguage) {
    const isZh = language === 'zh';
    return {
        title: isZh ? '2FA 动态码' : '2FA codes',
        quickQuery: isZh ? '快速查询' : 'Quick query',
        savedAccounts: isZh ? '已保存账号' : 'Saved accounts',
        description: isZh
            ? '粘贴 Base32 密钥即可在本机生成验证码，密钥不会上传到服务器。'
            : 'Paste a Base32 secret to generate a code locally. The secret is never uploaded.',
        viewDescription: isZh ? '查看说明' : 'View details',
        hideDescription: isZh ? '收起说明' : 'Hide details',
        secret: isZh ? '2FA 密钥' : '2FA secret',
        secretPlaceholder: isZh ? '粘贴 Base32 密钥' : 'Paste a Base32 secret',
        paste: isZh ? '粘贴' : 'Paste',
        query: isZh ? '查询动态码' : 'Generate code',
        querying: isZh ? '生成中' : 'Generating',
        currentCode: isZh ? '当前动态码' : 'Current code',
        copy: isZh ? '复制' : 'Copy',
        copySecret: isZh ? '复制密钥' : 'Copy secret',
        clearSecret: isZh ? '清空' : 'Clear',
        showValue: isZh ? '显示' : 'Show',
        hideValue: isZh ? '隐藏' : 'Hide',
        save: isZh ? '保存到列表' : 'Save to list',
        seconds: isZh ? '秒' : 'sec',
        privacyTitle: isZh ? '数据与隐私' : 'Data and privacy',
        noDatabase: isZh ? '不写入服务器数据库' : 'Not written to the server database',
        noUpload: isZh ? '密钥不会上传到服务器' : 'Secrets are never uploaded',
        localGeneration: isZh ? '验证码只在当前浏览器生成' : 'Codes are generated in this browser',
        persistentLocal: isZh
            ? '默认临时使用；主动启用后才加密保存'
            : 'Temporary by default; encrypted saving is opt-in',
        expand: isZh ? '展开' : 'Expand',
        collapse: isZh ? '收起' : 'Collapse',
        publicDevice: isZh
            ? '临时账号在锁定或离开页面后清除。加密保存需要独立口令；请下载加密备份。解锁期间仍应防范恶意脚本和浏览器扩展，仅在可信设备上使用。'
            : 'Temporary accounts clear when locked or leaving the page. Encrypted saving requires a separate passphrase; download an encrypted backup. Malicious scripts or extensions can still read data while unlocked. Use a trusted device.',
        storageUnavailable: isZh
            ? '请先解锁已保存的账号；仍可临时查询验证码。'
            : 'Unlock saved accounts first. Temporary code queries remain available.',
        accountList: isZh ? '已保存账号' : 'Saved accounts',
        batchImport: isZh ? '批量导入' : 'Bulk import',
        addAccount: isZh ? '添加账号' : 'Add account',
        projectName: isZh ? '项目名称' : 'Project name',
        update: isZh ? '保存修改' : 'Save changes',
        cancel: isZh ? '取消' : 'Cancel',
        batchFormat: isZh
            ? '每行格式：项目名称 | 2FA 密钥，也可每行只填一个密钥'
            : 'One per line: project name | 2FA secret, or one secret per line',
        batchPlaceholder: isZh
            ? '客服账号 01 | JBSWY3DPEHPK3PXP\nGEZDGNBVGY3TQOJQ'
            : 'Support account 01 | JBSWY3DPEHPK3PXP\nGEZDGNBVGY3TQOJQ',
        validRows: isZh ? '有效' : 'Valid',
        invalidRows: isZh ? '无效' : 'Invalid',
        line: isZh ? '第行' : 'Line',
        importAccounts: isZh ? '导入账号' : 'Import accounts',
        search: isZh ? '搜索项目名称' : 'Search project name',
        clearAll: isZh ? '清空全部' : 'Clear all',
        emptyTitle: isZh ? '还没有保存账号' : 'No saved accounts',
        emptyDescription: isZh
            ? '添加一个账号或批量导入密钥后，动态码会自动刷新。'
            : 'Add an account or import secrets to start generating codes.',
        noSearchResults: isZh ? '没有找到匹配的账号' : 'No matching accounts',
        dynamicCode: isZh ? '动态码' : 'Dynamic code',
        recentUse: isZh ? '最近使用' : 'Last used',
        reveal: isZh ? '显示密钥' : 'Show secret',
        hide: isZh ? '隐藏密钥' : 'Hide secret',
        more: isZh ? '更多' : 'More',
        moreActions: isZh ? '账号详情与操作' : 'Account details and actions',
        edit: isZh ? '编辑' : 'Edit',
        delete: isZh ? '删除' : 'Delete',
        neverUsed: isZh ? '尚未使用' : 'Not used yet',
        justNow: isZh ? '刚刚' : 'Just now',
        minutesAgo: isZh ? '分钟前' : 'minutes ago',
        hoursAgo: isZh ? '小时前' : 'hours ago',
        daysAgo: isZh ? '天前' : 'days ago',
        invalidSecret: isZh ? '请输入有效的 Base32 密钥' : 'Enter a valid Base32 secret',
        remoteQueryFailed: isZh
            ? '2FA 查码服务暂时不可用，请稍后重试。'
            : '2FA query service is temporarily unavailable.',
        secretRequired: isZh ? '请输入 2FA 密钥' : 'Enter a 2FA secret',
        projectRequired: isZh ? '请输入项目名称' : 'Enter a project name',
        projectTooLong: isZh ? '项目名称不能超过 80 个字符' : 'Project name cannot exceed 80 characters',
        duplicateSecret: isZh ? '该 2FA 密钥已存在' : 'This 2FA secret already exists',
        inputTooLarge: isZh
            ? '输入过大：最多 64K 字符、200 行，每行最多 1024 字符'
            : 'Input too large: maximum 64K characters, 200 lines, 1024 characters per line',
        accountLimit: isZh ? '最多可保存 100 个账号' : 'You can save up to 100 accounts',
        pasteFailed: isZh ? '无法读取剪贴板，请手动粘贴' : 'Could not read the clipboard. Paste manually.',
        copied: isZh ? '动态码已复制' : 'Code copied',
        secretCopied: isZh ? '密钥已复制' : 'Secret copied',
        copyFailed: isZh ? '复制失败，请手动复制' : 'Could not copy. Please copy manually.',
        accountAdded: isZh ? '账号已添加' : 'Account added',
        accountUpdated: isZh ? '账号已更新' : 'Account updated',
        accountDeleted: isZh ? '账号已删除' : 'Account deleted',
        accountsImported: isZh ? '账号已导入' : 'Accounts imported',
        accountsCleared: isZh ? '所有账号已清空' : 'All accounts cleared',
        deleteConfirm: isZh ? '确定删除这个 2FA 账号吗？' : 'Delete this 2FA account?',
        confirmDelete: isZh ? '确认删除' : 'Confirm deletion',
        deleting: isZh ? '删除中…' : 'Deleting…',
        deleteFailed: isZh
            ? '删除未完成，请确认账号已解锁后重试。'
            : 'Deletion failed. Make sure the accounts are unlocked and retry.',
        clearConfirm: isZh
            ? '确定清空当前身份在此浏览器中保存的所有 2FA 账号吗？此操作不能撤销。'
            : 'Clear all 2FA accounts for the current identity in this browser? This cannot be undone.',
    } as const;
}
