import { BookOpen, ChevronDown } from 'lucide-react';

import { parseCollectionGuide } from '../../../storefront-content-plugin/src/shared/collection-faq';
import { ContentText } from '../../../storefront-content-plugin/src/shared/content-text';
import { productDescriptionText, sanitizeProductDescription } from '../rich-text';
import { type StorefrontLanguage } from '../types';

import '../styles/category-intro.css';

export function categoryGuideContent(description: string | null | undefined, language: StorefrontLanguage) {
    const { overview: lead, title, body, faq } = parseCollectionGuide(description);
    const leadHtml = sanitizeProductDescription(lead, { textOnly: true });
    const plain = productDescriptionText(`<div>${leadHtml}</div>`);
    const firstBlock = leadHtml.split(/<br\s*\/?>|<\/(?:p|div|li|h[1-6])>/i, 1)[0];
    const firstLine = productDescriptionText(`<div>${firstBlock}</div>`) || plain;
    const sentence = title ? plain : (firstLine.match(/^.*?(?:[。！？]|[.!?](?=\s|$)|$)/u)?.[0] ?? '');
    const limit = language === 'zh' ? 72 : 150;
    const characters = Array.from(sentence);
    const summary =
        characters.length <= limit
            ? sentence
            : characters
                  .slice(0, limit - 1)
                  .join('')
                  .trimEnd() + '…';

    // Keep the original copy available when an excerpt is shortened or contains authored markup.
    let remaining = lead;
    if (lead.startsWith(summary) && summary) {
        remaining = lead.slice(summary.length).trimStart();
    } else if (firstLine === summary && /^<p>[^<]*<\/p>/i.test(lead)) {
        remaining = lead.replace(/^<p>[^<]*<\/p>/i, '').trimStart();
    } else if (plain === summary && !/<(?:a|li|table)\b/i.test(leadHtml)) {
        remaining = '';
    }
    const bodyHtml = sanitizeProductDescription([remaining, body].filter(Boolean).join('\n\n'), {
        textOnly: true,
    });
    return {
        summary,
        title,
        html: bodyHtml && productDescriptionText(`<div>${bodyHtml}</div>`) ? bodyHtml : undefined,
        faq,
    };
}

export function CategoryGuide({
    content: { title, html, faq },
    categoryName,
    language,
}: {
    content: ReturnType<typeof categoryGuideContent>;
    categoryName: string;
    language: StorefrontLanguage;
}) {
    if (!html && !faq.length) return null;
    return (
        <details className="category-guide">
            <summary className="type-label">
                <BookOpen aria-hidden="true" size={18} />
                <span>
                    {title ||
                        (language === 'zh' ? `${categoryName}怎么选？` : `${categoryName} buying guide`)}
                </span>
                <ChevronDown className="category-guide-chevron" aria-hidden="true" size={16} />
            </summary>
            <div className="category-guide-body">
                {html && <ContentText html={html} />}
                {faq.length > 0 && (
                    <dl className="category-faq">
                        {faq.map(item => (
                            <div key={item.question}>
                                <dt className="type-label">{item.question}</dt>
                                <dd>{item.answer}</dd>
                            </div>
                        ))}
                    </dl>
                )}
            </div>
        </details>
    );
}
