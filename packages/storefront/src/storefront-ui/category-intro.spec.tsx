// @vitest-environment jsdom

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { CategoryGuide, categoryGuideContent } from './category-intro';

function render(description: string | null | undefined, language: 'zh' | 'en' = 'zh') {
    const content = categoryGuideContent(description, language);
    const html = renderToStaticMarkup(
        <CategoryGuide categoryName="Coffee" content={content} language={language} />,
    );
    return { summary: content.summary, doc: new DOMParser().parseFromString(html, 'text/html') };
}

describe('category buying guide', () => {
    it('separates a published summary, guide heading, body and FAQ without duplicating the lead', () => {
        const { summary, doc } = render(
            '按月订阅。\n\n## 套餐怎么选？\n第一行\n第二行\n\n## 常见问题\n### 怎么交付？\n人工核对后开通。',
        );
        expect(summary).toBe('按月订阅。');
        expect(doc.querySelector('details:not([open]) > summary')?.textContent).toBe('套餐怎么选？');
        expect(doc.querySelector('.content-text')?.textContent).toBe('第一行第二行');
        expect(doc.querySelectorAll('.content-text br')).toHaveLength(1);
        expect(doc.querySelector('.category-faq dt')?.textContent).toBe('怎么交付？');
        expect(doc.querySelector('.category-faq dd')?.textContent).toBe('人工核对后开通。');
        expect(doc.body.textContent).not.toContain(summary);
    });

    it('uses the first sentence of an existing description and keeps the remaining advice', () => {
        const { summary, doc } = render('四档订阅，按额度选择。客服核对后开通。');
        expect(summary).toBe('四档订阅，按额度选择。');
        expect(doc.querySelector('summary')?.textContent).toBe('Coffee怎么选？');
        expect(doc.querySelector('.content-text')?.textContent).toBe('客服核对后开通。');
    });

    it('preserves legacy rich copy and links, and strips unsafe and visual elements', () => {
        const { summary, doc } = render(
            '<p>方案 &amp; 价格</p><p>请阅读<a href="/terms">条款</a>。</p><script>unsafe()</script><img src=x onerror=unsafe()>',
        );
        expect(summary).toBe('方案 & 价格');
        expect(doc.querySelector('.content-text a')?.getAttribute('href')).toBe('/terms');
        expect(doc.querySelector('script, img')).toBeNull();
        expect(doc.body.textContent).not.toContain('unsafe');
    });

    it.each([null, undefined, '', '  \n ', '<p></p>', '<script>foo()</script>'])(
        'omits empty or unsupported-only content (%s)',
        value => {
            const { summary, doc } = render(value);
            expect(summary).toBe('');
            expect(doc.querySelector('details')).toBeNull();
        },
    );

    it('shows a short description by itself and keeps a standalone link reachable', () => {
        expect(render('<p>只有一句。</p>').summary).toBe('只有一句。');
        expect(render('<p>只有一句。</p>').doc.querySelector('details')).toBeNull();
        expect(
            render('<p><a href="/terms">查看购买条件</a></p>').doc.querySelector('details a')?.textContent,
        ).toBe('查看购买条件');
    });

    it('keeps an oversized original accessible in full within the guide', () => {
        const description = '详细购买条件'.repeat(40);
        const { summary, doc } = render(description);
        expect(summary.length).toBeLessThan(description.length);
        expect(doc.querySelector('.content-text')?.textContent).toBe(description);
    });

    it('supports FAQ-only descriptions, localized titles and plain-text answers in the initial HTML', () => {
        const { summary, doc } = render(
            '## FAQ\n### Can I change plans?\nAsk before ordering.\n### Another question?\n<script>example</script>',
            'en',
        );
        expect(summary).toBe('');
        expect(doc.querySelector('details:not([open]) > summary')?.textContent).toBe('Coffee buying guide');
        expect(Array.from(doc.querySelectorAll('dt'), node => node.textContent)).toEqual([
            'Can I change plans?',
            'Another question?',
        ]);
        expect(Array.from(doc.querySelectorAll('dd'), node => node.textContent)).toEqual([
            'Ask before ordering.',
            '<script>example</script>',
        ]);
        expect(doc.querySelector('script')).toBeNull();
    });
});
