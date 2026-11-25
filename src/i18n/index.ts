import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const supportedLocales = ['ru', 'en', 'uk', 'pt', 'hi', 'id'] as const;
export type Locale = (typeof supportedLocales)[number];

const localesDir = join(import.meta.dir, '../../locales');
const bundles = new Map<string, Map<string, string>>();

function parseFtl(source: string): Map<string, string> {
    const entries = new Map<string, string>();
    let currentKey: string | undefined;
    let currentLines: string[] = [];

    function flush() {
        if (!currentKey) return;
        entries.set(currentKey, currentLines.join('\n').trimEnd());
        currentKey = undefined;
        currentLines = [];
    }

    for (const rawLine of source.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (trimmed.startsWith('#')) continue;
        if (
            currentKey &&
            (rawLine.startsWith('    ') || rawLine.startsWith('\t') || trimmed === '')
        ) {
            currentLines.push(trimmed === '' ? '' : rawLine.replace(/^ {1,4}|\t/, ''));
            continue;
        }
        flush();
        const match = /^([a-zA-Z0-9_-]+)\s*=\s*(.*)$/.exec(rawLine);
        if (!match) continue;
        currentKey = match[1];
        currentLines = match[2] ? [match[2]] : [];
    }
    flush();
    return entries;
}

function loadBundle(locale: string): Map<string, string> {
    const cached = bundles.get(locale);
    if (cached) return cached;
    const content = readFileSync(join(localesDir, `${locale}.ftl`), 'utf8');
    const parsed = parseFtl(content);
    bundles.set(locale, parsed);
    return parsed;
}

for (const locale of supportedLocales) {
    loadBundle(locale);
}

export function isSupportedLocale(value: string): value is Locale {
    return supportedLocales.some((locale) => locale === value);
}

export function t(locale: string, key: string, vars?: Record<string, string | number>): string {
    const bundle = bundles.get(locale) ?? bundles.get('en');
    const template = bundle?.get(key) ?? bundles.get('en')?.get(key) ?? key;
    if (!vars) return template;
    return template.replace(/\{\s*\$([a-zA-Z0-9_]+)\s*\}/g, (_, name: string) =>
        name in vars ? String(vars[name]) : '',
    );
}
