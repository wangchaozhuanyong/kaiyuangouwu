// organize-imports-ignore -- Preserve ESLint type import grouping.
import type { StorefrontLanguage } from '../types';
import { Languages } from 'lucide-react';
import type { ReactNode } from 'react';

import '../styles/standalone-tool-header.css';

export interface StandaloneToolHeaderProps {
    icon?: ReactNode;
    title: string;
    subtitle?: string;
    /** Optional centered navigation / segmented tabs for multi-view tools. */
    center?: ReactNode;
    /** Optional contextual right-side controls (help, status badge, refresh). */
    actions?: ReactNode;
    language?: StorefrontLanguage;
    onToggleLanguage?: () => void;
    /** Use `strong` when the page body already owns the primary `h1`. */
    headingAs?: 'h1' | 'strong';
    className?: string;
}

/**
 * Unified top masthead for independent plugin pages opened directly by URL or in a new tab.
 * Intentionally omits any storefront "back" button so every tool feels self-contained.
 */
export function StandaloneToolHeader({
    icon,
    title,
    subtitle,
    center,
    actions,
    language = 'zh',
    onToggleLanguage,
    headingAs = 'h1',
    className,
}: Readonly<StandaloneToolHeaderProps>) {
    const Heading = headingAs;
    const hasUtilities = Boolean(actions || onToggleLanguage);

    return (
        <header
            className={`standalone-masthead${center ? ' has-center' : ''}${className ? ` ${className}` : ''}`}
        >
            <div className="standalone-masthead-inner">
                <div className="standalone-masthead-identity">
                    {icon && (
                        <span className="standalone-masthead-icon" aria-hidden="true">
                            {icon}
                        </span>
                    )}
                    <div className="standalone-masthead-copy">
                        <Heading className="standalone-masthead-title">{title}</Heading>
                        {subtitle && <p className="standalone-masthead-subtitle">{subtitle}</p>}
                    </div>
                </div>

                {center && <div className="standalone-masthead-center">{center}</div>}

                {hasUtilities && (
                    <div className="standalone-masthead-actions">
                        {actions}
                        {onToggleLanguage && (
                            <button
                                type="button"
                                className="standalone-masthead-btn standalone-masthead-lang"
                                onClick={onToggleLanguage}
                                lang={language === 'zh' ? 'en' : 'zh-CN'}
                                aria-label={language === 'zh' ? 'Switch to English' : '切换为简体中文'}
                            >
                                <Languages aria-hidden="true" />
                                <span>{language === 'zh' ? 'EN' : '中文'}</span>
                            </button>
                        )}
                    </div>
                )}
            </div>
        </header>
    );
}
