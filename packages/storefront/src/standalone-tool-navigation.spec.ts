// @vitest-environment jsdom
import { preconnect } from 'react-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    readStandaloneLanguage,
    standaloneToolNavigation,
    syncStandaloneLanguage,
    warmStandaloneTool,
} from './standalone-tool-navigation';

vi.mock('react-dom', () => ({ preconnect: vi.fn() }));

describe('standalone tool navigation', () => {
    beforeEach(() => history.replaceState(null, '', '/'));

    it('reads standalone language from query params without inferring any storefront return action', () => {
        history.pushState(null, '', '/?lang=en&returnTo=https://example.test');
        expect(readStandaloneLanguage()).toBe('en');
        expect(standaloneToolNavigation()).toEqual({ language: 'en' });
        history.pushState(null, '', '/');
        expect(standaloneToolNavigation()).toEqual({ language: 'zh' });
    });

    it('syncs standalone language in the URL and document lang attribute', () => {
        syncStandaloneLanguage('en');
        expect(location.search).toBe('?lang=en');
        expect(document.documentElement.lang).toBe('en');
        syncStandaloneLanguage('zh');
        expect(location.search).toBe('');
        expect(document.documentElement.lang).toBe('zh-CN');
    });

    it('warms only the tool origin and skips offline, hidden and data-saving visits', () => {
        const anchor = document.createElement('a');
        anchor.href = 'https://tool.example.test/?lang=en';
        const event = { currentTarget: anchor } as Parameters<typeof warmStandaloneTool>[0];
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
        const original = Object.getOwnPropertyDescriptor(navigator, 'connection');
        try {
            vi.mocked(preconnect).mockClear();
            warmStandaloneTool(event);
            expect(preconnect).toHaveBeenCalledExactlyOnceWith('https://tool.example.test');
            hidden.mockReturnValue(true);
            warmStandaloneTool(event);
            hidden.mockReturnValue(false);
            online.mockReturnValue(false);
            warmStandaloneTool(event);
            online.mockReturnValue(true);
            Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } });
            warmStandaloneTool(event);
            Object.defineProperty(navigator, 'connection', {
                configurable: true,
                value: { effectiveType: '2g' },
            });
            warmStandaloneTool(event);
            expect(preconnect).toHaveBeenCalledTimes(1);
        } finally {
            hidden.mockRestore();
            online.mockRestore();
            if (original) Object.defineProperty(navigator, 'connection', original);
            else Reflect.deleteProperty(navigator, 'connection');
        }
    });
});
