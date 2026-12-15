import { Defuddle } from 'defuddle/node';
import { parseHTML } from 'linkedom';
import {
    createDefuddleFetch,
    LinkReaderError,
    normalizeUrl,
    safeFetch,
    type ResolveAddress,
    type ResolvedAddress,
    type SendRequest,
} from './fetch';

export type ReadRequest = {
    url: string;
    offset?: number;
    maxChars?: number;
    chatId?: string;
};

export type ReadPageResult = {
    url: string;
    title: string;
    author?: string;
    site?: string;
    published?: string;
    text: string;
    offset: number;
    totalChars: number;
    nextOffset: number | null;
};

type CachedPage = {
    url: string;
    title: string;
    author?: string;
    site?: string;
    published?: string;
    text: string;
    bytes: number;
    expiresAt: number;
};

export type LinkReaderServiceOptions = {
    now?: () => number;
    resolveAddress?: ResolveAddress;
    sendRequest?: SendRequest;
    timeoutMs?: number;
    maxConcurrency?: number;
    maxHostConcurrency?: number;
    globalPerMinute?: number;
    hostPerMinute?: number;
    chatPerMinute?: number;
    chatPerHour?: number;
    cacheTtlMs?: number;
    maxCacheEntries?: number;
    maxCacheBytes?: number;
    maxStoredChars?: number;
};

const defaultTimeoutMs = 15_000;
const defaultChunkChars = 36_000;
const minChunkChars = 1_000;
const maxChunkChars = 36_000;
const defaultMaxStoredChars = 500_000;
const defaultMaxCacheEntries = 100;
const defaultMaxCacheBytes = 32 * 1024 * 1024;
const defaultCacheTtlMs = 15 * 60 * 1000;
const maxTrackedRateKeys = 2_000;

class SlidingWindow {
    private readonly hits = new Map<string, number[]>();

    constructor(
        private readonly limit: number,
        private readonly windowMs: number,
        private readonly now: () => number,
    ) {}

    check(key: string): boolean {
        const current = this.now();
        const cutoff = current - this.windowMs;
        const recent = (this.hits.get(key) ?? []).filter((stamp) => stamp > cutoff);
        if (recent.length === 0) this.hits.delete(key);
        else this.hits.set(key, recent);
        return recent.length < this.limit;
    }

    take(key: string): boolean {
        const current = this.now();
        const cutoff = current - this.windowMs;
        const recent = (this.hits.get(key) ?? []).filter((stamp) => stamp > cutoff);
        if (recent.length >= this.limit) {
            this.hits.set(key, recent);
            return false;
        }
        recent.push(current);
        this.hits.delete(key);
        this.hits.set(key, recent);
        while (this.hits.size > maxTrackedRateKeys) {
            const oldest = this.hits.keys().next().value;
            if (oldest === undefined) break;
            this.hits.delete(oldest);
        }
        return true;
    }
}

function parseRetryAfterMs(header: string | null, now: number): number {
    if (!header) return 15_000;
    const seconds = Number(header.trim());
    if (Number.isFinite(seconds) && seconds > 0) {
        return Math.min(120_000, Math.max(5_000, Math.round(seconds * 1000)));
    }
    const parsedDate = Date.parse(header);
    if (Number.isFinite(parsedDate)) {
        const delta = parsedDate - now;
        if (delta > 0) return Math.min(120_000, Math.max(5_000, delta));
    }
    return 15_000;
}

function detectCharset(contentType: string, body: Buffer): string {
    const headerMatch = /charset=["']?([^\s;,"']+)/i.exec(contentType);
    if (headerMatch?.[1]) return headerMatch[1].toLowerCase();

    const head = body.subarray(0, 2048).toString('latin1');
    const metaCharset = /<meta[^>]+charset=["']?([^\s"';>]+)/i.exec(head);
    if (metaCharset?.[1]) return metaCharset[1].toLowerCase();

    const metaHttpEquiv = /<meta[^>]+content=["'][^"']*charset=([^\s"';]+)/i.exec(head);
    if (metaHttpEquiv?.[1]) return metaHttpEquiv[1].toLowerCase();

    return 'utf-8';
}

function decodeText(body: Buffer, contentType: string): string {
    const charset = detectCharset(contentType, body);
    try {
        return new TextDecoder(charset).decode(body);
    } catch {
        return new TextDecoder('utf-8').decode(body);
    }
}

function parseHtmlDocument(html: string, url: string) {
    const { document } = parseHTML(html);
    if (!('styleSheets' in document)) Reflect.set(document, 'styleSheets', []);
    if (document.defaultView && !('getComputedStyle' in document.defaultView)) {
        Reflect.set(document.defaultView, 'getComputedStyle', () => ({ display: '' }));
    }
    Reflect.set(document, 'URL', url);
    return document;
}

function clampChunkSize(requested: number | undefined): number {
    if (requested === undefined || !Number.isFinite(requested)) return defaultChunkChars;
    return Math.min(maxChunkChars, Math.max(minChunkChars, Math.floor(requested)));
}

function slicePage(page: CachedPage, offset: number, maxChars: number): ReadPageResult {
    const safeOffset = Number.isFinite(offset)
        ? Math.min(Math.max(0, Math.floor(offset)), page.text.length)
        : 0;
    const chunk = page.text.slice(safeOffset, safeOffset + maxChars);
    const next = safeOffset + chunk.length;
    const result: ReadPageResult = {
        url: page.url,
        title: page.title,
        text: chunk,
        offset: safeOffset,
        totalChars: page.text.length,
        nextOffset: next < page.text.length ? next : null,
    };
    if (page.author) result.author = page.author;
    if (page.site) result.site = page.site;
    if (page.published) result.published = page.published;
    return result;
}

export function createLinkReaderService(options: LinkReaderServiceOptions = {}) {
    const now = options.now ?? Date.now;
    const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    const maxConcurrency = options.maxConcurrency ?? 4;
    const maxHostConcurrency = options.maxHostConcurrency ?? 2;
    const cacheTtlMs = options.cacheTtlMs ?? defaultCacheTtlMs;
    const maxCacheEntries = options.maxCacheEntries ?? defaultMaxCacheEntries;
    const maxCacheBytes = options.maxCacheBytes ?? defaultMaxCacheBytes;
    const maxStoredChars = options.maxStoredChars ?? defaultMaxStoredChars;

    const globalWindow = new SlidingWindow(options.globalPerMinute ?? 30, 60_000, now);
    const hostWindow = new SlidingWindow(options.hostPerMinute ?? 12, 60_000, now);
    const ipWindow = new SlidingWindow(options.hostPerMinute ?? 12, 60_000, now);
    const chatMinuteWindow = new SlidingWindow(options.chatPerMinute ?? 10, 60_000, now);
    const chatHourWindow = new SlidingWindow(options.chatPerHour ?? 60, 3_600_000, now);
    const hostCooldowns = new Map<string, number>();
    const activeByHost = new Map<string, number>();

    const cache = new Map<string, CachedPage>();
    let cacheBytes = 0;
    const inFlight = new Map<string, Promise<CachedPage>>();
    let active = 0;

    function getCached(key: string): CachedPage | undefined {
        const entry = cache.get(key);
        if (!entry) return undefined;
        if (entry.expiresAt <= now()) {
            cache.delete(key);
            cacheBytes -= entry.bytes;
            return undefined;
        }
        // Touch for LRU ordering.
        cache.delete(key);
        cache.set(key, entry);
        return entry;
    }

    function storeCached(key: string, page: CachedPage) {
        const existing = cache.get(key);
        if (existing) {
            cache.delete(key);
            cacheBytes -= existing.bytes;
        }
        if (page.bytes > maxCacheBytes) return;
        cache.set(key, page);
        cacheBytes += page.bytes;
        while (cache.size > maxCacheEntries || cacheBytes > maxCacheBytes) {
            const oldestKey = cache.keys().next().value;
            if (oldestKey === undefined) break;
            const oldest = cache.get(oldestKey);
            cache.delete(oldestKey);
            if (oldest) cacheBytes -= oldest.bytes;
        }
    }

    function checkCooldown(hostname: string) {
        const until = hostCooldowns.get(hostname);
        if (!until) return;
        if (until <= now()) {
            hostCooldowns.delete(hostname);
            return;
        }
        throw new LinkReaderError('rate_limited', `Host ${hostname} is temporarily cooling down`);
    }

    function onThrottle(url: URL, retryAfter: string | null) {
        const current = now();
        hostCooldowns.set(url.hostname, current + parseRetryAfterMs(retryAfter, current));
        while (hostCooldowns.size > maxTrackedRateKeys) {
            const oldest = hostCooldowns.keys().next().value;
            if (oldest === undefined) break;
            hostCooldowns.delete(oldest);
        }
    }

    function beforeHop(url: URL, resolved: ResolvedAddress) {
        checkCooldown(url.hostname);
        if (!hostWindow.take(url.hostname) || !ipWindow.take(resolved.address)) {
            throw new LinkReaderError('rate_limited', 'Target host rate limit exceeded');
        }
    }

    async function fetchAndExtract(
        initialUrl: URL,
        cacheKey: string,
        signal?: AbortSignal,
    ): Promise<CachedPage> {
        const host = initialUrl.hostname;
        const hostActive = activeByHost.get(host) ?? 0;
        if (hostActive >= maxHostConcurrency) {
            throw new LinkReaderError('rate_limited', 'Too many concurrent requests to host');
        }
        activeByHost.set(host, hostActive + 1);
        const deadline = now() + timeoutMs;

        try {
            const response = await safeFetch(initialUrl.href, {
                deadline,
                allowHttp: true,
                signal,
                resolveAddress: options.resolveAddress,
                sendRequest: options.sendRequest,
                beforeHop,
                onThrottle,
            });

            if (response.status === 429) {
                throw new LinkReaderError('rate_limited', 'Origin returned 429');
            }
            if (response.status < 200 || response.status >= 300) {
                throw new LinkReaderError('fetch_failed', `HTTP ${response.status}`);
            }

            const contentType = response.headers.get('content-type') ?? '';
            const mime = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
            const decoded = decodeText(response.body, contentType);

            let title = '';
            let author: string | undefined;
            let site: string | undefined;
            let published: string | undefined;
            let text = '';

            if (mime === 'text/markdown' || mime === 'text/plain') {
                text = decoded.trim();
            } else if (mime === 'text/html' || mime === 'application/xhtml+xml') {
                const doc = parseHtmlDocument(decoded, response.url);
                const defuddleFetch = createDefuddleFetch({
                    deadline,
                    signal,
                    resolveAddress: options.resolveAddress,
                    sendRequest: options.sendRequest,
                    beforeHop,
                    onThrottle,
                });
                // SAFETY: Defuddle supports linkedom documents; its types expect the browser DOM interface.
                const result = await Defuddle(doc as Document, response.url, {
                    markdown: true,
                    useAsync: true,
                    includeReplies: false,
                    removeImages: true,
                    fetch: defuddleFetch,
                });
                title = (result.title ?? '').trim().slice(0, 500);
                author = result.author?.trim().slice(0, 200) || undefined;
                site = result.site?.trim().slice(0, 200) || undefined;
                published = result.published?.trim().slice(0, 100) || undefined;
                text = (result.content ?? '').trim();
            } else {
                throw new LinkReaderError(
                    'unsupported_content',
                    `Unsupported content-type: ${mime || 'unknown'}`,
                );
            }

            if (!text) throw new LinkReaderError('empty_page');
            if (text.length > maxStoredChars) {
                text = text.slice(0, maxStoredChars);
            }

            const page: CachedPage = {
                url: response.url,
                title,
                author,
                site,
                published,
                text,
                bytes: Buffer.byteLength(text, 'utf8') + Buffer.byteLength(title, 'utf8') + 256,
                expiresAt: now() + cacheTtlMs,
            };
            storeCached(cacheKey, page);
            if (response.url !== cacheKey) storeCached(response.url, page);
            return page;
        } finally {
            const remaining = (activeByHost.get(host) ?? 1) - 1;
            if (remaining <= 0) activeByHost.delete(host);
            else activeByHost.set(host, remaining);
        }
    }

    async function read(request: ReadRequest, signal?: AbortSignal): Promise<ReadPageResult> {
        const normalized = normalizeUrl(request.url, { allowHttp: true });
        const cacheKey = normalized.href;
        const offset = request.offset ?? 0;
        const maxChars = clampChunkSize(request.maxChars);

        const cached = getCached(cacheKey);
        if (cached) return slicePage(cached, offset, maxChars);

        const existing = inFlight.get(cacheKey);
        if (existing) {
            const page = await existing;
            return slicePage(page, offset, maxChars);
        }

        if (active >= maxConcurrency) {
            throw new LinkReaderError('busy', 'Reader busy');
        }
        checkCooldown(normalized.hostname);
        if (!hostWindow.check(normalized.hostname)) {
            throw new LinkReaderError('rate_limited', 'Target host rate limit exceeded');
        }
        if ((activeByHost.get(normalized.hostname) ?? 0) >= maxHostConcurrency) {
            throw new LinkReaderError('rate_limited', 'Too many concurrent requests to host');
        }
        if (request.chatId) {
            if (!chatMinuteWindow.check(request.chatId) || !chatHourWindow.check(request.chatId)) {
                throw new LinkReaderError('rate_limited', 'Chat rate limit exceeded');
            }
        }
        if (!globalWindow.take('global')) {
            throw new LinkReaderError('rate_limited', 'Global rate limit exceeded');
        }
        if (request.chatId) {
            chatMinuteWindow.take(request.chatId);
            chatHourWindow.take(request.chatId);
        }

        active++;
        const promise = fetchAndExtract(normalized, cacheKey, signal).finally(() => {
            active--;
            if (inFlight.get(cacheKey) === promise) inFlight.delete(cacheKey);
        });
        inFlight.set(cacheKey, promise);
        const page = await promise;
        return slicePage(page, offset, maxChars);
    }

    return { read };
}

export type LinkReaderService = ReturnType<typeof createLinkReaderService>;
