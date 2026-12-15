import { QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

import { standaloneEnvironmentMonitorApi } from '../src/api/standalone-environment-monitor';
import { EnvironmentMonitorPage } from '../src/client-plugins/environment-monitor/environment-monitor-page';
import { createStorefrontQueryClient } from '../src/query-client';
import { readStandaloneLanguage, syncStandaloneLanguage } from '../src/standalone-tool-navigation';
import { type StorefrontLanguage } from '../src/types';

const initialLanguage = readStandaloneLanguage();

function setDocumentLanguage(language: StorefrontLanguage) {
    document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
    document.title = language === 'zh' ? '环境检测' : 'Environment check';
}

function StandaloneEnvironmentMonitor() {
    const [language, setLanguage] = useState<StorefrontLanguage>(initialLanguage);

    function toggleLanguage() {
        const next: StorefrontLanguage = language === 'zh' ? 'en' : 'zh';
        syncStandaloneLanguage(next);
        setDocumentLanguage(next);
        setLanguage(next);
    }

    return (
        <EnvironmentMonitorPage
            api={standaloneEnvironmentMonitorApi}
            marketScope="standalone-environment-monitor"
            language={language}
            onToggleLanguage={toggleLanguage}
        />
    );
}

setDocumentLanguage(initialLanguage);
const root = document.getElementById('root');
if (!root) throw new Error('Missing environment check root');

createRoot(root).render(
    <QueryClientProvider client={createStorefrontQueryClient()}>
        <StandaloneEnvironmentMonitor />
    </QueryClientProvider>,
);
