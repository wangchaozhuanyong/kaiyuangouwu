import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
    blogCategories,
    emptyBlogDraft,
    skillProfileBody,
    type BlogPublicPage,
    type BlogPublishedArticle,
    type BlogSkillProfile,
} from '../../storefront-content-plugin/src/shared/news-blog';

import { BlogContent } from './pages/blog-content';
const article: BlogPublishedArticle = {
    ...emptyBlogDraft(),
    id: '1',
    slug: 'official-update',
    version: 2,
    title: '本地合成验收文章',
    summary: '仅用于验证页面。',
    body: '## 更新内容\n<script>alert(1)</script>\n## 使用限制\n依据官方资料核对。',
    category: 'chatgpt',
    publishedAt: '2026-11-01T00:00:00Z',
    reviewedAt: '2026-11-01T00:00:00Z',
    reviewerName: '本地验收编辑',
    readingMinutes: 1,
    sources: [{ label: '官方来源', url: 'https://openai.com/news/', accessedAt: '2026-11-01T00:00:00Z' }],
};
const page: BlogPublicPage = {
    title: 'AI 最新资讯与实用指南',
    description: '本地合成验收',
    items: [article],
    totalItems: 1,
    featured: article,
    article: null,
    relatedArticles: [],
};
describe('news blog server-renderable content', () => {
    it('uses source dates on news cards and labels the original site publication separately in details', () => {
        const news = { ...article, sourcePublishedAt: '2026-09-30T00:00:00Z' };
        const list = renderToStaticMarkup(<BlogContent page={{ ...page, items: [news], featured: null }} />);
        expect(list).toContain('消息日期：');
        expect(list).toContain('2026年9月30日');
        expect(list).not.toContain('2026年11月1日');
        const detail = renderToStaticMarkup(<BlogContent page={{ ...page, article: news }} />);
        expect(detail).toContain('消息日期：');
        expect(detail).toContain('本站发布：');
        expect(detail).toContain('2026年9月30日');
        expect(detail).toContain('2026年11月1日');
        const fallback = renderToStaticMarkup(<BlogContent page={{ ...page, featured: null }} />);
        expect(fallback).toContain('本站发布：');
        const skill = { ...news, category: 'skills' as const };
        const editorial = renderToStaticMarkup(
            <BlogContent page={{ ...page, items: [skill], featured: null }} />,
        );
        expect(editorial).not.toContain('消息日期：');
        expect(editorial).toContain('2026年11月1日');
    });

    it('gives only the featured cover its independent composition and keeps list and detail banners compact', () => {
        const other = { ...article, id: '2', slug: 'other' };
        const list = renderToStaticMarkup(<BlogContent page={{ ...page, items: [article, other] }} />);
        expect(list.match(/data-layout="feature"/g)).toHaveLength(1);
        expect(list).toContain('class="blog-feature-art"');
        expect(list).toContain('viewBox="200 0 200 132"');
        const category = renderToStaticMarkup(<BlogContent page={page} input={{ category: 'chatgpt' }} />);
        expect(category).not.toContain('data-layout="feature"');
        const detail = renderToStaticMarkup(<BlogContent page={{ ...page, article }} />);
        expect(detail).not.toContain('data-layout="feature"');
    });

    it('renders the standalone masthead without a storefront back link on list pages and with an in-blog return link on articles', () => {
        const listHtml = renderToStaticMarkup(<BlogContent page={{ ...page, article: null }} />);
        const listHeader = listHtml.match(
            /<header class="standalone-masthead[^"]*"[^>]*>(.*?)<\/header>/u,
        )?.[1];
        expect(listHeader).toContain('新闻博客');
        expect(listHeader).not.toContain('AI 资讯、实用指南与 Skill 推荐');
        expect(listHeader).toContain('aria-label="文章分类"');
        expect(listHeader).toContain('role="search"');
        expect(listHeader).not.toContain('/services');
        expect(listHtml).not.toContain('class="page-back-button"');
        expect(listHtml).toMatch(/<\/header><div[^>]*class="subpage-body"/u);

        for (const [entry, backHref] of [
            [article, '/zh/blog?category=chatgpt'],
            [{ ...article, category: 'skills' as const }, '/zh/blog?category=skills'],
        ] as const) {
            const detailHtml = renderToStaticMarkup(<BlogContent page={{ ...page, article: entry }} />);
            const detailHeader = detailHtml.match(
                /<header class="standalone-masthead"[^>]*>(.*?)<\/header>/u,
            )?.[1];
            expect(detailHeader).toContain(`href="${backHref}"`);
            expect(detailHeader).toContain('返回新闻博客');
        }
    });
    it('renders real article links and a GET search form before JavaScript', () => {
        const html = renderToStaticMarkup(<BlogContent page={page} />);
        expect(html).toContain('/zh/blog/official-update');
        expect(html).toContain('method="get"');
        expect(html).toContain('name="term"');
        expect(html).toContain('aria-label="文章分类"');
    });
    it('renders English article navigation, dates and reader labels in the server response', () => {
        const translated = {
            ...article,
            title: 'A new partnership',
            summary: 'Eligible agencies can use the agreement.',
            body: '## What changed\nEligible agencies can use the agreement.\n## Why it matters\nAccess is expanding.',
            reviewerName: 'Editor',
            sources: [{ ...article.sources[0], label: 'Official announcement' }],
            category: 'industry' as const,
        };
        const data = {
            ...page,
            title: 'AI news',
            items: [translated],
            featured: translated,
            relatedArticles: [],
        };
        const listing = renderToStaticMarkup(<BlogContent language="en" page={data} />);
        expect(listing).not.toContain('href="/en/services"');
        expect(listing).toContain('href="/en/blog/official-update"');
        expect(listing).not.toContain('fromBlogList=en');
        expect(listing).toContain('action="/en/blog"');
        expect(listing).toContain('aria-label="Article categories"');
        expect(listing).not.toContain('category=skills');
        expect(listing).toContain('November 1, 2026');
        expect(listing).not.toMatch(/[\p{Script=Han}]/u);
        const detail = renderToStaticMarkup(
            <BlogContent language="en" page={{ ...data, article: translated }} />,
        );
        expect(detail).toContain('href="/en/blog?category=industry"');
        expect(detail).toContain('Access is expanding.');
        expect(detail.split(translated.summary)).toHaveLength(2);
        expect(detail).not.toContain('blog-article-summary');
        expect(detail).not.toMatch(/[\p{Script=Han}]/u);
    });
    it('preserves the origin list through article links, native return and switching editions', () => {
        const input = { term: '合作', category: 'chatgpt', skip: 12 };
        const search = 'page=2&amp;term=%E5%90%88%E4%BD%9C&amp;category=chatgpt';
        const listing = renderToStaticMarkup(<BlogContent page={page} input={input} />);
        expect(listing).toContain('href="/zh/blog/official-update"');
        expect(listing).not.toContain('fromBlogList=zh');
        const ChineseDetail = renderToStaticMarkup(
            <BlogContent
                input={{ ...input, fromBlogList: 'zh' }}
                page={{ ...page, article, availableLanguages: ['zh_Hans', 'en'] }}
            />,
        );
        expect(ChineseDetail).toContain(`href="/zh/blog?${search}"`);
        expect(ChineseDetail).toContain('href="/en/blog/official-update"');
        expect(ChineseDetail).not.toContain('fromBlogList=zh');
        const EnglishDetail = renderToStaticMarkup(
            <BlogContent
                language="en"
                input={{ ...input, fromBlogList: 'zh' }}
                page={{ ...page, article, availableLanguages: ['en', 'zh_Hans'] }}
            />,
        );
        expect(EnglishDetail).toContain(`href="/zh/blog?${search}"`);
        expect(EnglishDetail).toContain('aria-label="Read in Simplified Chinese"');
        const untranslated = renderToStaticMarkup(
            <BlogContent page={{ ...page, article, availableLanguages: ['zh_Hans'] }} />,
        );
        expect(untranslated).toContain('href="/zh/blog?category=chatgpt"');
        expect(untranslated).not.toContain('aria-label="阅读英文版"');
    });
    it('renders registered source links once and keeps unsafe article references inert', () => {
        const url = article.sources[0].url;
        const body = '## 发生了什么\n参考下文。\n## 参考来源\n[官方来源](' + url + ')';
        const sources = [...article.sources, { ...article.sources[0], url: 'javascript:alert(1)' }];
        const detail = renderToStaticMarkup(
            <BlogContent page={{ ...page, article: { ...article, body, sources } }} />,
        );
        expect(detail.match(/参考来源/gu)).toHaveLength(1);
        expect(detail.match(/href="https:\/\/openai.com\/news\/"/gu)).toHaveLength(1);
        expect(detail).not.toContain('[官方来源]');
        expect(detail).not.toContain('javascript:');
    });
    it('shares one local vector library across repeated covers and resolves each category in the initial HTML', () => {
        const items = [...blogCategories, 'chatgpt' as const].map((category, index) => ({
            ...article,
            category,
            id: String(index),
        }));
        const html = renderToStaticMarkup(<BlogContent page={{ ...page, items, featured: null }} />);
        expect(html.match(/class="blog-theme-library"/g)).toHaveLength(1);
        expect(html).not.toContain('id="blog-results-title"');
        for (const category of blogCategories) {
            for (const prefix of ['blog-paper-', 'blog-art-', 'blog-masthead-']) {
                expect(html.match(new RegExp(`id="${prefix}${category}"`, 'g'))).toHaveLength(1);
                expect(html).toContain(`#${prefix}${category}`);
            }
        }
    });
    it('renders reviewed content, sources and directory while escaping markup', () => {
        const html = renderToStaticMarkup(<BlogContent page={{ ...page, article }} />);
        expect(html).toContain('id="section-1"');
        expect(html).not.toContain('blog-toc');
        expect(html).toContain('本地验收编辑');
        expect(html).not.toContain('skill-modules');
        expect(html).toContain('https://openai.com/news/');
        expect(html).toContain('&lt;script&gt;');
        expect(html).not.toContain('<script>alert(1)</script>');
    });
    it('provides a native directory before the reading body without duplicating section IDs', () => {
        const body = Array.from({ length: 4 }, (_, index) => `## 章节 ${index + 1}\n章节内容`).join('\n');
        const html = renderToStaticMarkup(<BlogContent page={{ ...page, article: { ...article, body } }} />);
        const directory = html.indexOf('class="blog-toc blog-toc-inline"');
        const reading = html.indexOf('class="blog-reading-body"');
        expect(directory).toBeGreaterThan(-1);
        expect(directory).toBeLessThan(reading);
        for (let n = 1; n <= 4; n++) {
            expect(html).toContain(`href="#section-${n}"`);
            expect(html.split(`id="section-${n}"`)).toHaveLength(2);
        }
    });
    it('shows a published Skill as anchored modules with one overview, a task list and a paired example', () => {
        const profile: BlogSkillProfile = {
            displayName: '任务交接',
            domain: 'office',
            purpose: '整理既有进展。',
            audience: '换班的同事',
            industries: ['技术支持'],
            capabilities: ['提取待办', '引用检查记录'],
            example: { input: '交接 <ticket>。', output: '交接文件。' },
            prerequisites: ['准备上下文。'],
            limitations: ['移除敏感内容。'],
        };
        const html = renderToStaticMarkup(
            <BlogContent
                page={{
                    ...page,
                    article: {
                        ...article,
                        category: 'skills',
                        format: 'SKILL',
                        skillProfile: profile,
                        summary: profile.purpose,
                        body: skillProfileBody(profile) + '\n## 编辑补充\n保留本次新增的说明。',
                    },
                }}
            />,
        );
        expect(html.split(profile.purpose)).toHaveLength(2);
        expect(html.split(profile.audience)).toHaveLength(2);
        expect(html).toContain('技术支持');
        expect(html).toMatch(/<ol class="skill-task-list"[^>]*><li>/u);
        expect(html).toContain('交接 &lt;ticket&gt;。');
        expect(html).toContain('<dl class="skill-example-pair">');
        expect(html).toContain('并非本站实测结果');
        expect(html).toContain('准备上下文。');
        expect(html).toContain('移除敏感内容。');
        expect(html).toContain('保留本次新增的说明。');
        for (let n = 1; n <= 6; n++) {
            expect(html).toContain(`href="#section-${n}"`);
            expect(html.split(`id="section-${n}"`)).toHaveLength(2);
        }
    });
    it('preserves a legacy Skill with custom paragraphs and an example without a matching output', () => {
        const html = renderToStaticMarkup(
            <BlogContent
                page={{
                    ...page,
                    article: {
                        ...article,
                        category: 'skills',
                        format: 'SKILL',
                        body: '无标题前言。\n## 自定义标题\n编辑原文。\n## 使用示例\n输入需求：尚未整理输出。',
                    },
                }}
            />,
        );
        for (const copy of [
            article.summary,
            '无标题前言。',
            '自定义标题',
            '编辑原文。',
            '输入需求：尚未整理输出。',
        ]) {
            expect(html).toContain(copy);
        }
        expect(html).not.toContain('skill-example-pair');
    });
    it('renders a resolved empty result with an actionable search state', () => {
        const html = renderToStaticMarkup(
            <BlogContent
                page={{ ...page, items: [], totalItems: 0, featured: null }}
                input={{ term: '找不到' }}
            />,
        );
        expect(html).toContain('没有找到相关文章');
        expect(html).toContain('浏览全部文章');
        expect(html).not.toContain('aria-busy="true"');
    });
    it('uses category artwork instead of requesting a stored cover, and keeps body-image attribution', () => {
        const sourceArticle: BlogPublishedArticle = {
            ...article,
            cover: {
                assetId: '1',
                url: '/assets/original.webp',
                alt: '官方原文配图',
                generated: false,
                kind: 'SOURCE',
                sourcePageUrl: 'https://openai.com/news/',
                originalUrl: 'https://images.openai.com/original.png',
                credit: 'OpenAI',
                rightsConfirmed: true,
            },
        };
        if (!sourceArticle.cover) throw new Error('Missing synthetic cover');
        const list = renderToStaticMarkup(
            <BlogContent page={{ ...page, items: [sourceArticle], featured: sourceArticle }} />,
        );
        expect(list).toContain('class="blog-theme"');
        expect(list).not.toContain('<img');
        expect(list).not.toContain('/assets/original.webp');
        const detail = renderToStaticMarkup(
            <BlogContent
                page={{
                    ...page,
                    article: {
                        ...sourceArticle,
                        illustrations: [{ ...sourceArticle.cover, caption: '正文出处' }],
                    },
                }}
            />,
        );
        expect(detail).toContain('原文配图');
        expect(detail).toContain(' · OpenAI');
        expect(detail).toContain('href="https://openai.com/news/"');
        expect(detail).not.toContain('AI 示意图');
    });
    it('shows the featured article once without turning the remaining list into an empty state', () => {
        const html = renderToStaticMarkup(<BlogContent page={page} />);
        expect(html.match(/<article /g)).toHaveLength(1);
        expect(html).toContain('blog-feature');
        expect(html).not.toContain('文章正在整理中');
        expect(html).toContain('<h1 class="sr-only">');
    });
    it('keeps categories, search and pagination as usable native URLs', () => {
        const html = renderToStaticMarkup(
            <BlogContent
                page={{ ...page, totalItems: 30 }}
                input={{ category: 'chatgpt', term: '更新', skip: 12 }}
            />,
        );
        expect(html).not.toContain('class="blog-feature"');
        expect(html).toContain('href="/zh/blog?term=%E6%9B%B4%E6%96%B0&amp;category=chatgpt&amp;page=3"');
        expect(html).toContain('href="/zh/blog?category=chatgpt"');
        expect(html).toContain('type="hidden" name="category" value="chatgpt"');
        expect(html).toContain('第 2 / 3 页');
    });
    it('shows a Skill GitHub action and automated attribution without inventing a reviewer', () => {
        const skillArticle: BlogPublishedArticle = {
            ...article,
            category: 'skills',
            format: 'SKILL',
            publicationMode: 'AUTOMATIC',
            reviewedAt: null,
            reviewerName: null,
            skill: {
                identity: 'skill-1',
                name: 'document-helper',
                repository: 'owner/repo',
                repositoryId: '10',
                repositoryUrl: 'https://github.com/owner/repo',
                directoryUrl: 'https://github.com/owner/repo/tree/main/skills/document-helper',
                stars: 2300,
                trend: 'RECENT',
                rankingUrl: 'https://www.skills.sh/trending',
                rankingLabel: 'Trending',
                rank: 3,
                observedAt: article.publishedAt,
                sourceCommit: 'a'.repeat(40),
            },
        };
        const list = renderToStaticMarkup(
            <BlogContent page={{ ...page, items: [skillArticle], featured: null }} />,
        );
        expect(list).toContain('热门 Skill');
        expect(list).toContain('href="https://github.com/owner/repo"');
        expect(list).toContain('查看 GitHub 仓库');
        expect(list).toContain('noopener noreferrer');
        const detail = renderToStaticMarkup(<BlogContent page={{ ...page, article: skillArticle }} />);
        expect(detail).toContain('自动整理');
        expect(detail).not.toContain('null 审核');
        expect(detail).not.toContain('本地验收编辑');
        expect(detail).toContain('查看 Skill 目录');
    });
});
