// organize-imports-ignore -- Preserve ESLint type import grouping.
import type { StorefrontLanguage } from '../src/types';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

import { standaloneMailQueryApi } from '../src/api/standalone-mail-query';
import { MailQueryPage } from '../src/client-plugins/mail-query/mail-query-page';
import { readStandaloneLanguage, syncStandaloneLanguage } from '../src/standalone-tool-navigation';

const initialLanguage = readStandaloneLanguage();
document.documentElement.dataset.standaloneTool = 'customer';
document.documentElement.lang = initialLanguage === 'zh' ? 'zh-CN' : 'en';
document.title = initialLanguage === 'zh' ? '邮箱查询服务' : 'Email lookup';

function StandaloneMailQuery() {
    const [language, setLanguage] = useState<StorefrontLanguage>(initialLanguage);

    function toggleLanguage() {
        const next: StorefrontLanguage = language === 'zh' ? 'en' : 'zh';
        syncStandaloneLanguage(next);
        document.title = next === 'zh' ? '邮箱查询服务' : 'Email lookup';
        setLanguage(next);
    }

    return (
        <MailQueryPage
            api={standaloneMailQueryApi}
            marketCode="standalone-mail"
            language={language}
            onToggleLanguage={toggleLanguage}
            standalone
        />
    );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing mail tool root');
createRoot(root).render(<StandaloneMailQuery />);
