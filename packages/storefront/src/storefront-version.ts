import { createRequestSignal } from './api/helpers';

// The document and /index.html share these build entries. SSR route styles and
// later lazy chunks vary by page and must not make the same build look newer.
const VERSIONED_ASSET_PATH = /\/assets\/(?:index|public-page-bootstrap)-[^/?#]+\.(?:css|js)$/i;

export const STOREFRONT_VERSION_CHECK_INTERVAL_MS = 5 * 60_000;
export const STOREFRONT_VERSION_MIN_CHECK_GAP_MS = 60_000;
const STOREFRONT_VERSION_CHECK_TIMEOUT_MS = 5_000;

export interface StorefrontVersionFetchOptions {
    baseUrl?: string;
    fetchImpl?: typeof fetch;
    indexPath?: string;
    now?: () => number;
    signal?: AbortSignal;
}

export function storefrontAssetFingerprint(references: Iterable<string>, baseUrl: string): string | null {
    const assets = new Set<string>();
    for (const reference of references) {
        try {
            const url = new URL(reference, baseUrl);
            if (VERSIONED_ASSET_PATH.test(url.pathname)) {
                assets.add(`${url.origin}${url.pathname}${url.search}`);
            }
        } catch {
            // Ignore malformed or non-URL asset references.
        }
    }
    return assets.size > 0 ? [...assets].sort().join('|') : null;
}

export function extractStorefrontAssetFingerprint(indexHtml: string, baseUrl: string): string | null {
    const references: string[] = [];
    for (const tag of indexHtml.match(/<(?:link|script)\b[^>]*>/giu) ?? []) {
        const isStylesheet = /^<link\b/iu.test(tag) && /\brel\s*=\s*(["'])stylesheet\1/iu.test(tag);
        const isModuleScript = /^<script\b/iu.test(tag) && /\btype\s*=\s*(["'])module\1/iu.test(tag);
        if (!isStylesheet && !isModuleScript) continue;
        const reference = tag.match(/\b(?:href|src)\s*=\s*(["'])(.*?)\1/iu)?.[2];
        if (reference) references.push(reference);
    }
    return storefrontAssetFingerprint(references, baseUrl);
}

export function currentStorefrontAssetFingerprint(
    documentRef: Document = document,
    baseUrl: string = window.location.href,
): string | null {
    const references = Array.from(
        documentRef.querySelectorAll<HTMLLinkElement | HTMLScriptElement>(
            'link[rel="stylesheet"][href], script[type="module"][src]',
        ),
        element => element.getAttribute('href') ?? element.getAttribute('src') ?? '',
    );
    return storefrontAssetFingerprint(references, baseUrl);
}

export async function fetchStorefrontAssetFingerprint(
    options: StorefrontVersionFetchOptions = {},
): Promise<string | null> {
    const baseUrl = options.baseUrl ?? window.location.href;
    const indexUrl = new URL(options.indexPath ?? '/index.html', baseUrl);
    indexUrl.searchParams.set('__storefront_version', String((options.now ?? Date.now)()));
    const request = createRequestSignal(options.signal, STOREFRONT_VERSION_CHECK_TIMEOUT_MS);
    try {
        const response = await (options.fetchImpl ?? fetch)(indexUrl, {
            cache: 'no-store',
            credentials: 'same-origin',
            headers: { accept: 'text/html' },
            signal: request.signal,
        });
        if (!response.ok) {
            await response.body?.cancel();
            return null;
        }
        return extractStorefrontAssetFingerprint(await response.text(), baseUrl);
    } finally {
        request.cleanup();
    }
}
