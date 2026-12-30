// @vitest-environment jsdom
/* eslint-disable import/order -- The repository import organizer keeps type-only relative imports after libraries. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActiveCustomer } from '../../types';
import type { TwoFactorAccount } from './types';

import { generateTotp } from './totp';
import { TwoFactorPage } from './two-factor-page';

const storageState = vi.hoisted(() => ({
    available: false,
    exists: false,
    unlocked: false,
    accounts: [] as TwoFactorAccount[],
}));

vi.mock('./use-browser-vault', () => ({
    useBrowserVault: () => ({
        accounts: storageState.accounts,
        available: storageState.available,
        exists: storageState.exists,
        legacy: false,
        unlocked: storageState.unlocked,
        busy: false,
        error: false,
        canWrite: !storageState.exists || storageState.unlocked,
        save: vi.fn().mockResolvedValue(true),
        lock: vi.fn(),
        open: vi.fn(),
        backup: vi.fn(),
    }),
}));

vi.mock('./totp', async () => {
    const actual = await vi.importActual<typeof import('./totp')>('./totp');
    return {
        ...actual,
        generateTotp: vi.fn(() => Promise.resolve('123456')),
    };
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const customer: ActiveCustomer = {
    id: 'customer-1',
    firstName: '测试',
    lastName: '用户',
    emailAddress: 'customer@example.com',
    phoneNumber: null,
    addresses: [],
    orders: { items: [], totalItems: 0 },
};

describe('TwoFactorPage', () => {
    let container: HTMLDivElement;
    let root: ReturnType<typeof createRoot>;

    beforeEach(() => {
        storageState.available = false;
        storageState.exists = false;
        storageState.unlocked = false;
        storageState.accounts = [];
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        document.body.innerHTML = '';
        vi.clearAllMocks();
        vi.unstubAllGlobals();
    });

    it.each(['zh', 'en'] as const)(
        'explains standalone storage without linking a storefront account in %s',
        language => {
            storageState.available = true;
            act(() =>
                root.render(
                    <TwoFactorPage
                        customer={null}
                        language={language}
                        standalone
                        onSignIn={() => undefined}
                        onNotify={() => undefined}
                    />,
                ),
            );
            const setup = [...container.querySelectorAll('button')].find(button =>
                button.textContent?.includes(language === 'zh' ? '启用加密保存' : 'Enable encrypted saving'),
            );
            expect(setup).toBeDefined();
            act(() => setup?.click());
            expect(container.querySelector('.page-back-button, a')).toBeNull();
            expect(container.textContent).toContain(language === 'zh' ? '同一保管库' : 'same vault');
            expect(container.textContent).not.toMatch(/商城|store account/);
        },
    );

    it.each(['zh', 'en'] as const)('reveals, copies and clears the pasted secret in %s', async language => {
        const secret = 'JBSWY3DPEHPK3PXP';
        const writeText = vi.fn().mockResolvedValue(undefined);
        const onNotify = vi.fn();
        vi.stubGlobal('navigator', { clipboard: { readText: vi.fn().mockResolvedValue(secret), writeText } });
        await act(async () => {
            root.render(
                <TwoFactorPage
                    customer={null}
                    language={language}
                    onBack={vi.fn()}
                    onSignIn={vi.fn()}
                    onNotify={onNotify}
                />,
            );
            await Promise.resolve();
        });
        const input = container.querySelector<HTMLInputElement>('#storefront-two-factor-secret');
        if (!input?.parentElement) throw new Error('Missing secret input');
        const buttons = input.parentElement.querySelectorAll<HTMLButtonElement>('button');
        const [paste, clear, copySecret, reveal] = buttons;
        expect(input.type).toBe('password');
        expect(reveal.disabled).toBe(true);
        expect(copySecret.disabled).toBe(true);
        expect(clear.disabled).toBe(true);
        await act(async () => {
            paste.click();
            await Promise.resolve();
        });
        expect(input.value).toBe(secret);
        act(() => reveal.click());
        expect(input.type).toBe('text');
        expect(reveal.getAttribute('aria-pressed')).toBe('true');
        act(() => reveal.click());
        expect(input.type).toBe('password');
        await act(async () => {
            copySecret.click();
            await Promise.resolve();
        });
        expect(writeText).toHaveBeenLastCalledWith(secret);
        expect(onNotify).toHaveBeenLastCalledWith(language === 'zh' ? '密钥已复制' : 'Secret copied');
        await act(async () => {
            input.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await Promise.resolve();
        });
        expect(container.querySelector('.two-factor-query-result')?.textContent).toContain('123 456');
        const copyCode = container.querySelector<HTMLButtonElement>('.two-factor-query-result button');
        await act(async () => {
            copyCode?.click();
            await Promise.resolve();
        });
        expect(writeText).toHaveBeenLastCalledWith('123456');
        expect(onNotify).toHaveBeenLastCalledWith(language === 'zh' ? '动态码已复制' : 'Code copied');
        act(() => {
            reveal.click();
            clear.click();
        });
        expect(input.value).toBe('');
        expect(input.type).toBe('password');
        expect(container.querySelector('.two-factor-query-result')).toBeNull();
        expect(document.activeElement).toBe(input);
        expect(clear.disabled).toBe(true);
    });

    it('reports clipboard failure and prevents an in-flight code from returning after clearing', async () => {
        const onNotify = vi.fn();
        vi.stubGlobal('navigator', {
            clipboard: {
                readText: vi.fn().mockResolvedValue('JBSWY3DPEHPK3PXP'),
                writeText: vi.fn().mockRejectedValue(new Error('Permission denied')),
            },
        });
        await act(async () => {
            root.render(
                <TwoFactorPage
                    customer={null}
                    language="zh"
                    onBack={vi.fn()}
                    onSignIn={vi.fn()}
                    onNotify={onNotify}
                />,
            );
            await Promise.resolve();
        });
        const input = container.querySelector<HTMLInputElement>('#storefront-two-factor-secret');
        if (!input?.parentElement) throw new Error('Missing secret input');
        const [paste, clear, copySecret] = input.parentElement.querySelectorAll<HTMLButtonElement>('button');
        await act(async () => {
            paste.click();
            await Promise.resolve();
        });
        await act(async () => {
            copySecret.click();
            await Promise.resolve();
        });
        expect(onNotify).toHaveBeenLastCalledWith('复制失败，请手动复制');
        let finishGeneration!: (code: string) => void;
        vi.mocked(generateTotp).mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    finishGeneration = resolve;
                }),
        );
        await act(async () => {
            input.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await Promise.resolve();
        });
        act(() => clear.click());
        await act(async () => {
            finishGeneration('654321');
            await Promise.resolve();
        });
        expect(input.value).toBe('');
        expect(container.querySelector('.two-factor-query-result')).toBeNull();
        expect(container.querySelector('[role="alert"]')).toBeNull();
    });

    it('allows a temporary account when persistent storage is unavailable', async () => {
        await act(async () => {
            root.render(
                <TwoFactorPage
                    customer={customer}
                    language="zh"
                    onBack={vi.fn()}
                    onSignIn={vi.fn()}
                    onNotify={vi.fn()}
                />,
            );
            await Promise.resolve();
        });

        const secretInput = container.querySelector<HTMLInputElement>('#storefront-two-factor-secret');
        expect(secretInput).not.toBeNull();

        act(() => {
            const valueSetter = Object.getOwnPropertyDescriptor(
                HTMLInputElement.prototype,
                'value',
            )?.set?.bind(secretInput);
            valueSetter?.('JBSWY3DPEHPK3PXP');
            secretInput?.dispatchEvent(new Event('input', { bubbles: true }));
        });

        await act(async () => {
            secretInput?.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await Promise.resolve();
        });

        const saveButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find(button =>
            button.textContent?.includes('保存到列表'),
        );
        expect(saveButton).toBeDefined();
        expect(saveButton?.disabled).toBe(false);
    });

    it('allows an anonymous visitor to generate a code without signing in', async () => {
        await act(async () => {
            root.render(
                <TwoFactorPage
                    customer={null}
                    language="zh"
                    onBack={vi.fn()}
                    onSignIn={vi.fn()}
                    onNotify={vi.fn()}
                />,
            );
            await Promise.resolve();
        });

        expect(container.textContent).not.toContain('登录后使用 2FA 工具');
        const secretInput = container.querySelector<HTMLInputElement>('#storefront-two-factor-secret');
        expect(secretInput).not.toBeNull();

        act(() => {
            const valueSetter = Object.getOwnPropertyDescriptor(
                HTMLInputElement.prototype,
                'value',
            )?.set?.bind(secretInput);
            valueSetter?.('JBSWY3DPEHPK3PXP');
            secretInput?.dispatchEvent(new Event('input', { bubbles: true }));
        });

        await act(async () => {
            secretInput?.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await Promise.resolve();
        });

        expect(container.textContent).toContain('123 456');
    });

    it('collapses both explanations by default and expands them on request', async () => {
        storageState.available = true;
        await act(async () => {
            root.render(
                <TwoFactorPage
                    customer={customer}
                    language="zh"
                    onBack={vi.fn()}
                    onSignIn={vi.fn()}
                    onNotify={vi.fn()}
                />,
            );
            await Promise.resolve();
        });

        const secretLabel = container.querySelector<HTMLLabelElement>(
            'label[for="storefront-two-factor-secret"]',
        );
        expect(secretLabel?.classList.contains('sr-only')).toBe(false);
        expect(container.querySelector('#storefront-two-factor-query-description')).toBeNull();
        expect(container.querySelector('#storefront-two-factor-privacy-details')).toBeNull();

        const queryDescriptionButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
            button => button.textContent?.includes('查看说明'),
        );
        const privacyButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find(button =>
            button.textContent?.includes('数据与隐私'),
        );
        expect(queryDescriptionButton?.getAttribute('aria-expanded')).toBe('false');
        expect(privacyButton?.getAttribute('aria-expanded')).toBe('false');

        act(() => {
            queryDescriptionButton?.click();
            privacyButton?.click();
        });

        expect(container.querySelector('#storefront-two-factor-query-description')?.textContent).toContain(
            '密钥不会上传到服务器',
        );
        expect(container.querySelector('#storefront-two-factor-privacy-details')?.textContent).toContain(
            '默认临时使用',
        );
    });

    it('keeps each account compact and moves secondary details into the more menu', async () => {
        storageState.available = true;
        storageState.accounts = [
            {
                id: 'account-1',
                projectName: '测试',
                secret: 'JBSWY3DPEHPK3PXP',
                createdAt: '2026-08-29T00:00:00.000Z',
                lastUsedAt: null,
            },
        ];

        await act(async () => {
            root.render(
                <TwoFactorPage
                    customer={customer}
                    language="zh"
                    onBack={vi.fn()}
                    onSignIn={vi.fn()}
                    onNotify={vi.fn()}
                />,
            );
            await Promise.resolve();
        });

        const accountCard = [...container.querySelectorAll<HTMLElement>('article')].find(article =>
            article.textContent?.includes('测试'),
        );
        expect(accountCard).toBeDefined();
        expect(accountCard?.children).toHaveLength(2);
        expect(accountCard?.querySelector('[role="dialog"]')).toBeNull();

        const moreButton = accountCard?.querySelector<HTMLButtonElement>(
            'button[aria-label="测试 账号详情与操作"]',
        );
        expect(moreButton?.getAttribute('aria-expanded')).toBe('false');

        act(() => moreButton?.click());

        const moreMenu = accountCard?.querySelector<HTMLElement>('[role="dialog"]');
        expect(moreButton?.getAttribute('aria-expanded')).toBe('true');
        expect(moreMenu?.textContent).toContain('最近使用: 尚未使用');
        expect(moreMenu?.textContent).toContain('显示密钥');
        expect(moreMenu?.textContent).toContain('编辑');
        expect(moreMenu?.textContent).toContain('删除');

        act(() => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(accountCard?.querySelector('[role="dialog"]')).toBeNull();
        expect(moreButton?.getAttribute('aria-expanded')).toBe('false');
        expect(document.activeElement).toBe(moreButton);

        act(() => moreButton?.click());
        const editButton = [...(accountCard?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
            button => button.textContent === '编辑',
        );
        act(() => editButton?.click());
        expect(accountCard?.querySelector('[role="dialog"]')).toBeNull();
        expect(container.querySelector<HTMLInputElement>('.two-factor-account-form input')?.value).toBe(
            '测试',
        );
    });

    it('keeps account actions together and right aligned while the header can reflow on narrow screens', async () => {
        storageState.available = true;
        await act(async () => {
            root.render(
                <TwoFactorPage
                    customer={customer}
                    language="zh"
                    onBack={vi.fn()}
                    onSignIn={vi.fn()}
                    onNotify={vi.fn()}
                />,
            );
            await Promise.resolve();
        });

        const headerTitle = [...container.querySelectorAll<HTMLHeadingElement>('h2')].find(h2 =>
            h2.textContent?.includes('已保存账号'),
        );
        expect(headerTitle).toBeDefined();

        const headerRow = headerTitle?.closest('div')?.parentElement;
        expect(headerRow).not.toBeNull();
        expect(headerRow?.className).toContain('flex');
        expect(headerRow?.className).toContain('items-center');
        expect(headerRow?.className).toContain('justify-between');
        expect(headerRow?.className).toContain('flex-wrap');

        const buttonGroup = headerRow?.lastElementChild as HTMLElement;
        expect(buttonGroup?.className).toContain('flex');
        expect(buttonGroup?.className).toContain('shrink-0');
        expect(buttonGroup?.className).toContain('ml-auto');
        expect(buttonGroup?.className).toContain('items-center');
        expect(buttonGroup?.className).not.toContain('flex-wrap');

        const batchBtn = [...buttonGroup.querySelectorAll('button')].find(btn =>
            btn.textContent?.includes('批量导入'),
        );
        const addBtn = [...buttonGroup.querySelectorAll('button')].find(btn =>
            btn.textContent?.includes('添加账号'),
        );
        expect(batchBtn).toBeDefined();
        expect(addBtn).toBeDefined();
        expect(batchBtn?.className).toContain('shrink-0');
        expect(batchBtn?.className).toContain('whitespace-nowrap');
        expect(addBtn?.className).toContain('shrink-0');
        expect(addBtn?.className).toContain('whitespace-nowrap');
    });

    it('keeps locked accounts separate from temporary queries and does not claim the vault is empty', async () => {
        storageState.available = true;
        storageState.exists = true;
        await act(async () => {
            root.render(
                <TwoFactorPage
                    customer={customer}
                    language="zh"
                    onBack={vi.fn()}
                    onSignIn={vi.fn()}
                    onNotify={vi.fn()}
                />,
            );
            await Promise.resolve();
        });
        const query = container.querySelector('.two-factor-query');
        const accounts = container.querySelector('.two-factor-accounts');
        expect(query?.querySelector('.two-factor-vault')).toBeNull();
        expect(accounts?.querySelector('[data-vault-state="locked"]')).not.toBeNull();
        expect(accounts?.textContent).not.toContain('0 / 100');
        expect(accounts?.querySelector('.two-factor-empty')).toBeNull();
        expect(accounts?.querySelector('.two-factor-account-form')).toBeNull();
        expect(
            [...(accounts?.querySelectorAll('button') ?? [])].some(button =>
                button.textContent?.includes('添加账号'),
            ),
        ).toBe(false);
        expect(container.querySelector('[role="alert"]')).toBeNull();
        const secret = query?.querySelector<HTMLInputElement>('input');
        act(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
                secret,
                'JBSWY3DPEHPK3PXP',
            );
            secret?.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => {
            secret?.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await Promise.resolve();
        });
        expect(query?.textContent).toContain('123 456');
        expect(query?.textContent).toContain('复制');
        expect(query?.textContent).not.toContain('保存到列表');
        const unlock = [...(query?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
            button => button.textContent === '去解锁',
        );
        await act(async () => {
            unlock?.click();
            await Promise.resolve();
        });
        expect(container.querySelector('.two-factor-workspace')?.getAttribute('data-view')).toBe('accounts');
        expect(document.activeElement).toBe(accounts?.querySelector('input[type="password"]'));
        const queryTab = container.querySelector<HTMLButtonElement>('#two-factor-query-tab');
        act(() => queryTab?.click());
        expect(queryTab?.getAttribute('aria-selected')).toBe('true');
        expect(secret?.value).toBe('JBSWY3DPEHPK3PXP');
        expect(query?.textContent).toContain('123 456');
    });

    it('resolves TOTP- query codes through the same-origin proxy without uploading raw Base32 secrets', async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            Response.json({
                success: true,
                data: {
                    label: 'cl***@example.invalid',
                    code: '654321',
                    period: 30,
                    remainingSeconds: 22,
                    expiresAt: '2026-12-30T10:00:30.000Z',
                },
            }),
        );
        vi.stubGlobal('fetch', fetchMock);
        storageState.available = true;
        act(() =>
            root.render(
                <TwoFactorPage
                    customer={null}
                    language="zh"
                    standalone
                    onSignIn={() => undefined}
                    onNotify={() => undefined}
                />,
            ),
        );
        const query = container.querySelector('#two-factor-query-panel');
        const input = query?.querySelector<HTMLInputElement>('input');
        const code = 'TOTP-AbCdEfGhJkMnPqRsTuVwXyZ01234';
        act(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, code);
            input?.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => {
            input?.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await Promise.resolve();
            await Promise.resolve();
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][0]).toBe('/api/totp/code');
        expect(query?.textContent).toContain('654 321');
        expect(query?.textContent).toContain('cl***@example.invalid');
        expect(query?.textContent).not.toContain('保存到列表');
    });
});
