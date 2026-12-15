import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
    CategoryClientPluginSlot,
    ClientPluginSlot,
    resolveCategoryClientPlugins,
    resolveClientPlugins,
} from './client-plugins/client-plugin-registry';
import { type StorefrontContentBlock, type StorefrontContentItem } from './types';

function pluginItem(
    code: string,
    placement: string,
    position: number,
    settings: Record<string, unknown> = {},
): StorefrontContentItem {
    return {
        id: `${code}-${position}`,
        enabled: true,
        position,
        imageUrl: null,
        targetType: 'NONE',
        targetValue: null,
        settings: { pluginCode: code, placement, ...settings },
        label: code,
        description: '',
    };
}

function pluginBlock(items: StorefrontContentItem[]): StorefrontContentBlock {
    return {
        id: 'client-plugins',
        code: 'storefront-client-plugins',
        type: 'CLIENT_PLUGINS',
        enabled: true,
        position: 10_001,
        startsAt: null,
        endsAt: null,
        imageUrl: null,
        backgroundColor: null,
        textColor: null,
        targetType: 'NONE',
        targetValue: null,
        settings: null,
        title: '客户端插件配置',
        subtitle: '',
        body: '',
        ctaLabel: '',
        items,
    };
}

describe('category client plugin registry', () => {
    it.each(['zh', 'en'] as const)('renders the blog entry in %s before hydration', language => {
        const block = pluginBlock([pluginItem('news-blog-entry', 'BUSINESS_SERVICES_MAIN', 0)]);
        const html = renderToString(
            <ClientPluginSlot
                block={block}
                placement="BUSINESS_SERVICES_MAIN"
                language={language}
                onNavigate={() => undefined}
            />,
        );
        expect(html).toContain(`href="/${language}/blog"`);
        expect(html).toContain(language === 'zh' ? '新闻博客' : 'News blog');
        expect(html).not.toContain('<button');
    });
    it.each([
        ['zh', 'GPT自助充值', '进入充值'],
        ['en', 'GPT self-service recharge', 'Recharge'],
    ] as const)('includes every configured tool in the first %s server render', (language, title, action) => {
        const block = pluginBlock([
            pluginItem('ai-image-studio-entry', 'BUSINESS_SERVICES_MAIN', 0),
            pluginItem('two-factor-code-tool', 'BUSINESS_SERVICES_MAIN', 1),
            pluginItem('icloud-mail-query-entry', 'BUSINESS_SERVICES_MAIN', 2),
            pluginItem('gpt-recharge-entry', 'BUSINESS_SERVICES_MAIN', 3),
        ]);
        const render = () =>
            renderToString(
                <ClientPluginSlot
                    block={block}
                    placement="BUSINESS_SERVICES_MAIN"
                    toolsFirst
                    language={language}
                    onNavigate={() => undefined}
                />,
            );

        // No prior client import or async render may be required to keep a visible
        // tool in the replacement HTML during a document refresh.
        const first = render();
        expect(first).toContain(title);
        expect(first).toContain(action);
        expect(first.match(/<(?:button|a) /g)).toHaveLength(4);
        expect(first).not.toContain('data-msg="Switched to client rendering');
        block.items[3].enabled = false;
        const disabled = render();
        expect(disabled).not.toContain(title);
        expect(disabled.match(/<(?:button|a) /g)).toHaveLength(3);
    });

    it('groups tools and assistance without losing managed order or rendering empty groups', () => {
        const block = pluginBlock([
            pluginItem('category-support-entry', 'BUSINESS_SERVICES_MAIN', 0),
            pluginItem('icloud-mail-query-entry', 'BUSINESS_SERVICES_MAIN', 1),
            pluginItem('category-coupon-entry', 'BUSINESS_SERVICES_MAIN', 2),
            pluginItem('two-factor-code-tool', 'BUSINESS_SERVICES_MAIN', 3),
        ]);
        const render = () =>
            renderToStaticMarkup(
                <ClientPluginSlot
                    block={block}
                    placement="BUSINESS_SERVICES_MAIN"
                    toolsFirst
                    language="zh"
                    onNavigate={() => undefined}
                />,
            );
        const markup = render();
        expect(markup.indexOf('邮件验证码查询')).toBeLessThan(markup.indexOf('2FA 动态码'));
        expect(markup.indexOf('2FA 动态码')).toBeLessThan(markup.indexOf('选购遇到问题？'));
        expect(markup.indexOf('选购遇到问题？')).toBeLessThan(markup.indexOf('先领券，再选购'));
        expect(markup.match(/<(?:button|a) /g)).toHaveLength(4);
        expect(markup).toContain('category-client-plugin-group is-assistance');
        block.items[1].enabled = false;
        block.items[3].enabled = false;
        expect(render()).not.toContain('category-client-plugin-group is-tools');
        expect(render()).not.toContain('2FA 动态码');
        block.items[0].enabled = false;
        block.items[2].enabled = false;
        expect(render()).toBe('');
    });

    it('resolves registered plugins by placement and configured order', () => {
        const block = pluginBlock([
            pluginItem('category-support-entry', 'BEFORE_PRODUCT_LIST', 2),
            pluginItem('category-coupon-entry', 'BEFORE_PRODUCT_LIST', 1),
            pluginItem('category-support-entry', 'AFTER_PRODUCT_LIST', 0),
        ]);

        expect(resolveCategoryClientPlugins(block, 'BEFORE_PRODUCT_LIST').map(item => item.code)).toEqual([
            'category-coupon-entry',
            'category-support-entry',
        ]);
    });

    it('ignores unknown plugins, invalid placements and disabled layouts', () => {
        const block = pluginBlock([
            pluginItem('not-released', 'BEFORE_PRODUCT_LIST', 0),
            pluginItem('category-coupon-entry', 'NOT_A_SLOT', 1),
        ]);

        expect(resolveCategoryClientPlugins(block, 'BEFORE_PRODUCT_LIST')).toEqual([]);
        block.enabled = false;
        expect(resolveCategoryClientPlugins(block, 'BEFORE_PRODUCT_LIST')).toEqual([]);
    });

    it('renders the configured customer-facing plugin in its slot', () => {
        const markup = renderToStaticMarkup(
            <CategoryClientPluginSlot
                block={pluginBlock([pluginItem('category-coupon-entry', 'BEFORE_PRODUCT_LIST', 0)])}
                placement="BEFORE_PRODUCT_LIST"
                categoryContext={{
                    activeCollectionId: 'all',
                    ancestorCollectionIds: [],
                }}
                language="zh"
                onNavigate={() => undefined}
            />,
        );

        expect(markup).toContain('先领券，再选购');
        expect(markup).toContain('去领券');
        expect(markup).toContain('is-before-product-list');
    });

    it('shows selected-category plugins only in the configured category tree', () => {
        const item = pluginItem('category-coupon-entry', 'BEFORE_PRODUCT_LIST', 0, {
            categoryScope: 'SELECTED',
            categoryIds: ['digital-products'],
            includeChildren: true,
        });
        const block = pluginBlock([item]);

        expect(
            resolveCategoryClientPlugins(block, 'BEFORE_PRODUCT_LIST', {
                activeCollectionId: 'software',
                ancestorCollectionIds: ['digital-products'],
            }).map(plugin => plugin.code),
        ).toEqual(['category-coupon-entry']);
        expect(
            resolveCategoryClientPlugins(block, 'BEFORE_PRODUCT_LIST', {
                activeCollectionId: 'home-goods',
                ancestorCollectionIds: [],
            }),
        ).toEqual([]);

        item.settings = { ...item.settings, includeChildren: false };
        expect(
            resolveCategoryClientPlugins(block, 'BEFORE_PRODUCT_LIST', {
                activeCollectionId: 'software',
                ancestorCollectionIds: ['digital-products'],
            }),
        ).toEqual([]);
    });

    it('shows business-service plugins without applying category restrictions', () => {
        const block = pluginBlock([
            pluginItem('category-support-entry', 'BUSINESS_SERVICES_MAIN', 1, {
                categoryScope: 'SELECTED',
                categoryIds: [],
                includeChildren: true,
            }),
            pluginItem('category-coupon-entry', 'BEFORE_PRODUCT_LIST', 0),
        ]);

        expect(resolveClientPlugins(block, 'BUSINESS_SERVICES_MAIN').map(plugin => plugin.code)).toEqual([
            'category-support-entry',
        ]);

        const markup = renderToStaticMarkup(
            <ClientPluginSlot
                block={block}
                placement="BUSINESS_SERVICES_MAIN"
                language="zh"
                onNavigate={() => undefined}
            />,
        );
        expect(markup).toContain('选购遇到问题？');
        expect(markup).toContain('is-business-services-main');
    });

    it('renders the AI image studio entry only when the client plugin is enabled', () => {
        const item = pluginItem('ai-image-studio-entry', 'BUSINESS_SERVICES_MAIN', 0);
        const block = pluginBlock([item]);
        const markup = renderToStaticMarkup(
            <ClientPluginSlot
                block={block}
                placement="BUSINESS_SERVICES_MAIN"
                language="zh"
                onNavigate={() => undefined}
            />,
        );

        expect(markup).toContain('AI 图片工坊');
        expect(markup).toContain('开始创作');
        item.enabled = false;
        expect(resolveClientPlugins(block, 'BUSINESS_SERVICES_MAIN')).toEqual([]);
    });

    it('keeps the shared iCloud entry independently configurable for each store', () => {
        const enabled = pluginBlock([pluginItem('icloud-mail-query-entry', 'BUSINESS_SERVICES_MAIN', 0)]);
        const disabled = pluginBlock([pluginItem('icloud-mail-query-entry', 'BUSINESS_SERVICES_MAIN', 0)]);
        disabled.items[0].enabled = false;
        expect(resolveClientPlugins(enabled, 'BUSINESS_SERVICES_MAIN').map(plugin => plugin.code)).toEqual([
            'icloud-mail-query-entry',
        ]);
        expect(resolveClientPlugins(disabled, 'BUSINESS_SERVICES_MAIN')).toEqual([]);
        expect(resolveClientPlugins(enabled, 'BUSINESS_SERVICES_MAIN')).toHaveLength(1);
    });

    it('only renders a configured address tool entry, with a clean external URL and no referral header', () => {
        const app = (block: StorefrontContentBlock) =>
            renderToStaticMarkup(
                <ClientPluginSlot
                    block={block}
                    placement="BUSINESS_SERVICES_MAIN"
                    language="en"
                    onNavigate={() => undefined}
                />,
            );
        const item = pluginItem('tax-free-address-entry', 'BUSINESS_SERVICES_MAIN', 0);
        expect(app(pluginBlock([]))).not.toContain('address.moyaoai.com');
        const html = app(pluginBlock([item]));
        expect(html).toContain('href="https://address.moyaoai.com/?lang=en"');
        expect(html).toMatch(/referrerPolicy="no-referrer"/i);
        expect(html).not.toContain('#back');
        item.enabled = false;
        expect(app(pluginBlock([item]))).not.toContain('address.moyaoai.com');
    });

    it.each([
        ['two-factor-code-tool', '2fa'],
        ['icloud-mail-query-entry', 'mail'],
    ])('publishes a clean standalone link for %s', (code, subdomain) => {
        const html = renderToStaticMarkup(
            <ClientPluginSlot
                block={pluginBlock([pluginItem(code, 'BUSINESS_SERVICES_MAIN', 0)])}
                placement="BUSINESS_SERVICES_MAIN"
                language="en"
                onNavigate={() => undefined}
            />,
        );
        expect(html).toContain(`href="https://${subdomain}.moyaoai.com/?lang=en"`);
        expect(html).not.toContain('#back');
        expect(html).toMatch(/referrerPolicy="no-referrer"/i);
    });

    it('renders the registered 2FA client plugin', () => {
        const markup = renderToStaticMarkup(
            <ClientPluginSlot
                block={pluginBlock([pluginItem('two-factor-code-tool', 'BUSINESS_SERVICES_MAIN', 0)])}
                placement="BUSINESS_SERVICES_MAIN"
                language="zh"
                onNavigate={() => undefined}
            />,
        );

        expect(markup).toContain('2FA 动态码');
        expect(markup).toContain('立即使用');
        expect(
            resolveClientPlugins(
                pluginBlock([pluginItem('two-factor-code-tool', 'BUSINESS_SERVICES_MAIN', 0)]),
                'BUSINESS_SERVICES_MAIN',
            ).map(plugin => plugin.code),
        ).toEqual(['two-factor-code-tool']);
    });

    it('renders the registered iCloud mail query client plugin', () => {
        const markup = renderToStaticMarkup(
            <ClientPluginSlot
                block={pluginBlock([pluginItem('icloud-mail-query-entry', 'BUSINESS_SERVICES_MAIN', 0)])}
                placement="BUSINESS_SERVICES_MAIN"
                language="zh"
                onNavigate={() => undefined}
            />,
        );

        expect(markup).toContain('邮件验证码查询');
        expect(markup).toContain('立即查询');
        expect(
            resolveClientPlugins(
                pluginBlock([pluginItem('icloud-mail-query-entry', 'BUSINESS_SERVICES_MAIN', 0)]),
                'BUSINESS_SERVICES_MAIN',
            ).map(plugin => plugin.code),
        ).toEqual(['icloud-mail-query-entry']);
    });

    it('opens every tool plugin in a new tab with clean standalone URLs (no #back markers)', () => {
        const block = pluginBlock([
            pluginItem('ai-image-studio-entry', 'BUSINESS_SERVICES_MAIN', 0),
            pluginItem('two-factor-code-tool', 'BUSINESS_SERVICES_MAIN', 1),
            pluginItem('icloud-mail-query-entry', 'BUSINESS_SERVICES_MAIN', 2),
            pluginItem('gpt-recharge-entry', 'BUSINESS_SERVICES_MAIN', 3),
            pluginItem('news-blog-entry', 'BUSINESS_SERVICES_MAIN', 4),
            pluginItem('environment-monitor-entry', 'BUSINESS_SERVICES_MAIN', 5),
            pluginItem('tax-free-address-entry', 'BUSINESS_SERVICES_MAIN', 6),
        ]);
        const markup = renderToStaticMarkup(
            <ClientPluginSlot
                block={block}
                placement="BUSINESS_SERVICES_MAIN"
                toolsFirst
                language="zh"
                onNavigate={() => undefined}
            />,
        );

        expect(markup).not.toContain('#back');
        expect(markup).not.toContain('<button');
        expect(markup.match(/target="_blank"/g)).toHaveLength(7);
        expect(markup).toContain('href="https://2fa.moyaoai.com/"');
        expect(markup).toContain('href="https://mail.moyaoai.com/"');
        expect(markup).toContain('href="https://recharge.moyaoai.com/"');
        expect(markup).toContain('href="https://check.moyaoai.com/"');
        expect(markup).toContain('href="https://address.moyaoai.com/"');
        expect(markup).toContain('href="/image-studio"');
        expect(markup).toContain('href="/zh/blog"');
    });
});
