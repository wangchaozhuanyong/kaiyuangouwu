// organize-imports-ignore -- Preserve ESLint type import grouping.
import type { StorefrontLanguage } from '../src/types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';

import { standaloneAddressApi } from '../src/api/tax-free-address';
import { TaxFreeAddressPage } from '../src/client-plugins/tax-free-address/tax-free-address-page';
import { readStandaloneLanguage, syncStandaloneLanguage } from '../src/standalone-tool-navigation';
import './styles.css';

const initialLanguage = readStandaloneLanguage();
document.documentElement.lang = initialLanguage === 'zh' ? 'zh-CN' : 'en';
document.title = initialLanguage === 'zh' ? '免税地址提取' : 'Tax-free address templates';

const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
});

function StandaloneTaxFreeAddress() {
    const [language, setLanguage] = useState<StorefrontLanguage>(initialLanguage);

    function toggleLanguage() {
        const next: StorefrontLanguage = language === 'zh' ? 'en' : 'zh';
        syncStandaloneLanguage(next);
        document.title = next === 'zh' ? '免税地址提取' : 'Tax-free address templates';
        setLanguage(next);
    }

    return (
        <QueryClientProvider client={client}>
            <TaxFreeAddressPage
                api={standaloneAddressApi}
                language={language}
                onToggleLanguage={toggleLanguage}
            />
        </QueryClientProvider>
    );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing address tool root');
createRoot(root).render(<StandaloneTaxFreeAddress />);
