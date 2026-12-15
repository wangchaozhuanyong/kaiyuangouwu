// organize-imports-ignore -- Preserve ESLint type import grouping.
import type { StorefrontLanguage } from './types';
import type { SyntheticEvent } from 'react';
import { preconnect } from 'react-dom';

import { shouldPrefetchMedia } from './hooks/useOnlineStatus';

/** Prepare only the connection on intent; never open the tool or read customer data. */
export function warmStandaloneTool(event: SyntheticEvent<HTMLAnchorElement>) {
    if (document.hidden || navigator.onLine === false || !shouldPrefetchMedia()) return;
    preconnect(event.currentTarget.origin);
}

/** Read the initial UI language from the standalone tool URL (`?lang=en` -> English, default Chinese). */
export function readStandaloneLanguage(href: string = window.location.href): StorefrontLanguage {
    const location = new URL(href);
    return location.searchParams.get('lang') === 'en' ? 'en' : 'zh';
}

/** Persist the chosen standalone language in the URL without reloading or recording any referrer. */
export function syncStandaloneLanguage(language: StorefrontLanguage) {
    const url = new URL(window.location.href);
    if (language === 'en') url.searchParams.set('lang', 'en');
    else url.searchParams.delete('lang');
    history.replaceState(history.state, '', url);
    document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
}

/** Standalone tool pages always open independently with no storefront return navigation. */
export function standaloneToolNavigation(): { language: StorefrontLanguage } {
    return { language: readStandaloneLanguage() };
}
