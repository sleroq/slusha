import { resolve4, resolve6 } from 'node:dns/promises';
import http, { type IncomingHttpHeaders } from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import ipaddr from 'ipaddr.js';

export type LinkReaderErrorCode =
    | 'unsupported_url'
    | 'rate_limited'
    | 'busy'
    | 'timeout'
    | 'too_large'
    | 'unsupported_content'
    | 'empty_page'
    | 'fetch_failed';

const statusByCode = {
    unsupported_url: 400,
    too_large: 413,
    unsupported_content: 415,
    empty_page: 422,
    rate_limited: 429,
    fetch_failed: 502,
    busy: 503,
    timeout: 504,
} satisfies Record<LinkReaderErrorCode, number>;

export class LinkReaderError extends Error {
    readonly code: LinkReaderErrorCode;
    readonly status: number;

    constructor(code: LinkReaderErrorCode, message?: string) {
        super(message ?? code);
        this.name = 'LinkReaderError';
        this.code = code;
        this.status = statusByCode[code];
    }
}

export type ResolvedAddress = {
    address: string;
    family: 4 | 6;
    port?: number;
};

export type ResolveAddress = (host: string, deadline: number) => Promise<ResolvedAddress>;

export type SendRequest = (
    url: URL,
    resolved: ResolvedAddress,
    method: string,
    headers: Record<string, string>,
    bodyBytes: Buffer | undefined,
    maxBytes: number,
    deadline: number,
    signal?: AbortSignal,
) => Promise<SafeFetchResult>;

export type SafeFetchResult = {
    url: string;
    status: number;
    headers: Headers;
    body: Buffer;
};

export type SafeFetchOptions = {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Uint8Array;
    deadline: number;
    signal?: AbortSignal;
    maxBytes?: number;
    maxRedirects?: number;
    allowHttp?: boolean;
    subrequest?: boolean;
    resolveAddress?: ResolveAddress;
    sendRequest?: SendRequest;
    beforeHop?: (url: URL, resolved: ResolvedAddress) => void;
    onThrottle?: (url: URL, retryAfter: string | null) => void;
};

const defaultUserAgent =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const defaultPageAccept =
    'text/html,application/xhtml+xml,text/markdown;q=0.9,text/plain;q=0.8,*/*;q=0.1';
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const defaultMaxBytes = 5 * 1024 * 1024;
const defaultMaxRedirects = 5;
const forbiddenHeaders = new Set([
    'authorization',
    'connection',
    'content-length',
    'cookie',
    'host',
    'proxy-authorization',
    'transfer-encoding',
]);
const blockedHostSuffixes = [
    '.local',
    '.localhost',
    '.internal',
    '.home.arpa',
    '.lan',
    '.localdomain',
];
const hostnamePattern =
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isPublicIp(ip: string): boolean {
    try {
        return ipaddr.process(ip).range() === 'unicast';
    } catch {
        return false;
    }
}

export function isAllowedSubrequestHost(hostname: string): boolean {
    return (
        hostname === 'youtube.com' ||
        hostname.endsWith('.youtube.com') ||
        hostname === 'old.reddit.com' ||
        hostname === 'www.reddit.com' ||
        hostname === 'publish.twitter.com' ||
        hostname === 'api.fxtwitter.com'
    );
}

export function normalizeUrl(
    raw: string,
    options: { allowHttp?: boolean; subrequest?: boolean } = {},
): URL {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new LinkReaderError('unsupported_url', 'Invalid URL');
    }

    const allowHttp = options.allowHttp ?? false;
    const protocolOk = url.protocol === 'https:' || (allowHttp && url.protocol === 'http:');
    if (!protocolOk || url.username || url.password || url.port) {
        throw new LinkReaderError(
            'unsupported_url',
            'Unsupported URL scheme, credentials, or port',
        );
    }

    const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
    if (
        !hostname ||
        hostname.startsWith('[') ||
        ipaddr.isValid(hostname) ||
        !hostnamePattern.test(hostname) ||
        hostname === 'localhost' ||
        blockedHostSuffixes.some((suffix) => hostname.endsWith(suffix))
    ) {
        throw new LinkReaderError('unsupported_url', 'Unsupported hostname');
    }

    if (options.subrequest && !isAllowedSubrequestHost(hostname)) {
        throw new LinkReaderError('unsupported_url', 'Subrequest host not allowed');
    }

    url.hash = '';
    return url;
}

async function resolveFamily(
    resolver: (host: string) => Promise<string[]>,
    host: string,
): Promise<string[]> {
    try {
        return await resolver(host);
    } catch {
        return [];
    }
}

export async function resolvePublicAddress(
    host: string,
    deadline: number,
): Promise<ResolvedAddress> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new LinkReaderError('timeout');

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const [v4, v6] = await Promise.race([
            Promise.all([resolveFamily(resolve4, host), resolveFamily(resolve6, host)]),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new LinkReaderError('timeout')), remaining);
            }),
        ]);

        const all = [...v4, ...v6];
        if (all.length === 0) throw new LinkReaderError('fetch_failed', 'DNS resolution failed');
        if (!all.every(isPublicIp)) {
            throw new LinkReaderError('unsupported_url', 'Non-public address rejected');
        }
        if (v4[0]) return { address: v4[0], family: 4 };
        return { address: v6[0]!, family: 6 };
    } finally {
        clearTimeout(timer);
    }
}

function isYoutubeWatchPage(url: URL, method: string): boolean {
    return (
        method === 'GET' &&
        (url.hostname === 'www.youtube.com' ||
            url.hostname === 'm.youtube.com' ||
            url.hostname === 'youtube.com') &&
        (url.pathname === '/watch' || url.pathname.startsWith('/shorts/'))
    );
}

function buildHeaders(
    url: URL,
    method: string,
    extra: Record<string, string> | undefined,
    bodyBytes: Buffer | undefined,
    subrequest: boolean,
): Record<string, string> {
    const headers = new Map<string, string>([
        ['Host', url.hostname],
        ['Accept-Encoding', 'gzip, deflate, br'],
        ['Connection', 'close'],
        ['User-Agent', defaultUserAgent],
    ]);
    if (!subrequest) {
        headers.set('Accept', defaultPageAccept);
    }
    if (isYoutubeWatchPage(url, method)) {
        // Bypass EU consent wall on server-side YouTube watch fetches.
        headers.set('Cookie', 'SOCS=CAI');
    }
    if (extra) {
        for (const [key, value] of Object.entries(extra)) {
            const lower = key.toLowerCase();
            if (forbiddenHeaders.has(lower) || lower === 'accept-encoding') continue;
            if (lower === 'user-agent') headers.set('User-Agent', value);
            else if (lower === 'accept') headers.set('Accept', value);
            else headers.set(key, value);
        }
    }
    if (bodyBytes !== undefined) {
        headers.set('Content-Length', String(bodyBytes.byteLength));
    }
    return Object.fromEntries(headers);
}

function toWebHeaders(raw: IncomingHttpHeaders): Headers {
    const headers = new Headers();
    for (const [key, value] of Object.entries(raw)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
            for (const item of value) headers.append(key, item);
        } else {
            headers.set(key, value);
        }
    }
    return headers;
}

function createDecompressor(encoding: string | undefined) {
    const normalized = encoding?.trim().toLowerCase();
    if (!normalized || normalized === 'identity') return undefined;
    if (normalized === 'gzip' || normalized === 'x-gzip') return createGunzip();
    if (normalized === 'deflate') return createInflate();
    if (normalized === 'br') return createBrotliDecompress();
    throw new LinkReaderError('unsupported_content', `Unsupported content-encoding: ${normalized}`);
}

function sendPinnedRequest(
    url: URL,
    resolved: ResolvedAddress,
    method: string,
    headers: Record<string, string>,
    bodyBytes: Buffer | undefined,
    maxBytes: number,
    deadline: number,
    signal?: AbortSignal,
): Promise<SafeFetchResult> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return Promise.reject(new LinkReaderError('timeout'));
    if (signal?.aborted) return Promise.reject(new LinkReaderError('timeout', 'Request aborted'));

    const isHttps = url.protocol === 'https:';
    const port = resolved.port ?? (isHttps ? 443 : 80);

    return new Promise((resolve, reject) => {
        let settled = false;
        let responseStream: http.IncomingMessage | undefined;
        let activeSocket: net.Socket | undefined;

        function fail(error: Error) {
            if (settled) return;
            settled = true;
            cleanup();
            req.destroy();
            responseStream?.destroy();
            activeSocket?.destroy();
            reject(error instanceof LinkReaderError ? error : new LinkReaderError('fetch_failed'));
        }

        function succeed(result: SafeFetchResult) {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(result);
        }

        function onAbort() {
            fail(new LinkReaderError('timeout', 'Request aborted'));
        }
        const timer = setTimeout(() => fail(new LinkReaderError('timeout')), remaining);
        signal?.addEventListener('abort', onAbort, { once: true });

        function cleanup() {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
        }

        const req = http.request(
            {
                method,
                host: url.hostname,
                port,
                path: `${url.pathname}${url.search}`,
                headers,
                createConnection: () => {
                    const socket = isHttps
                        ? tls.connect({
                              host: resolved.address,
                              port,
                              servername: url.hostname,
                          })
                        : net.connect({
                              host: resolved.address,
                              port,
                              family: resolved.family,
                          });
                    activeSocket = socket;
                    return socket;
                },
            },
            (res) => {
                responseStream = res;
                const status = res.statusCode ?? 0;
                const webHeaders = toWebHeaders(res.headers);

                if (redirectStatuses.has(status)) {
                    succeed({ url: url.href, status, headers: webHeaders, body: Buffer.alloc(0) });
                    res.destroy();
                    req.destroy();
                    return;
                }

                const contentLength = Number(res.headers['content-length']);
                if (Number.isFinite(contentLength) && contentLength > maxBytes) {
                    fail(new LinkReaderError('too_large'));
                    return;
                }

                let decompressor: ReturnType<typeof createDecompressor>;
                try {
                    decompressor = createDecompressor(
                        typeof res.headers['content-encoding'] === 'string'
                            ? res.headers['content-encoding']
                            : undefined,
                    );
                } catch (error) {
                    fail(
                        error instanceof LinkReaderError
                            ? error
                            : new LinkReaderError('unsupported_content'),
                    );
                    return;
                }

                const output = decompressor ? res.pipe(decompressor) : res;
                if (decompressor) {
                    let rawSize = 0;
                    res.on('data', (chunk: Buffer) => {
                        rawSize += chunk.byteLength;
                        if (rawSize > maxBytes) {
                            decompressor.destroy();
                            fail(new LinkReaderError('too_large'));
                        }
                    });
                    res.on('error', fail);
                }

                const chunks: Buffer[] = [];
                let decodedSize = 0;

                output.on('data', (chunk: Buffer) => {
                    decodedSize += chunk.byteLength;
                    if (decodedSize > maxBytes) {
                        decompressor?.destroy();
                        fail(new LinkReaderError('too_large'));
                        return;
                    }
                    chunks.push(chunk);
                });
                output.on('end', () => {
                    webHeaders.delete('content-encoding');
                    webHeaders.delete('content-length');
                    succeed({
                        url: url.href,
                        status,
                        headers: webHeaders,
                        body: Buffer.concat(chunks),
                    });
                });
                output.on('error', fail);
            },
        );

        req.on('error', fail);
        if (bodyBytes !== undefined) req.write(bodyBytes);
        req.end();
    });
}

export async function safeFetch(
    rawUrl: string,
    options: SafeFetchOptions,
): Promise<SafeFetchResult> {
    const maxBytes = options.maxBytes ?? defaultMaxBytes;
    const maxRedirects = options.maxRedirects ?? defaultMaxRedirects;
    const resolveAddress = options.resolveAddress ?? resolvePublicAddress;
    const sendRequest = options.sendRequest ?? sendPinnedRequest;
    const subrequest = options.subrequest ?? false;
    const allowHttp = subrequest ? false : (options.allowHttp ?? true);

    let currentUrl = normalizeUrl(rawUrl, { allowHttp, subrequest });
    let method = (options.method ?? 'GET').toUpperCase();
    let bodyBytes =
        options.body === undefined
            ? undefined
            : typeof options.body === 'string'
              ? Buffer.from(options.body, 'utf8')
              : Buffer.from(options.body);
    const requestHeaders = options.headers ? { ...options.headers } : undefined;

    for (let hop = 0; hop <= maxRedirects; hop++) {
        const resolved = await resolveAddress(currentUrl.hostname, options.deadline);
        options.beforeHop?.(currentUrl, resolved);
        const headers = buildHeaders(currentUrl, method, requestHeaders, bodyBytes, subrequest);
        const result = await sendRequest(
            currentUrl,
            resolved,
            method,
            headers,
            bodyBytes,
            maxBytes,
            options.deadline,
            options.signal,
        );

        if (result.status === 429 || result.status === 503) {
            options.onThrottle?.(currentUrl, result.headers.get('retry-after'));
        }

        if (redirectStatuses.has(result.status)) {
            const location = result.headers.get('location');
            if (!location || hop === maxRedirects) {
                throw new LinkReaderError('fetch_failed', 'Too many redirects');
            }
            let nextHref: string;
            try {
                nextHref = new URL(location, currentUrl).href;
            } catch {
                throw new LinkReaderError('fetch_failed', 'Invalid redirect location');
            }
            currentUrl = normalizeUrl(nextHref, {
                allowHttp,
                subrequest,
            });
            if (
                result.status === 303 ||
                ((result.status === 301 || result.status === 302) && method === 'POST')
            ) {
                method = 'GET';
                bodyBytes = undefined;
                if (requestHeaders) {
                    for (const key of Object.keys(requestHeaders)) {
                        if (key.toLowerCase() === 'content-type') delete requestHeaders[key];
                    }
                }
            }
            continue;
        }

        return result;
    }

    throw new LinkReaderError('fetch_failed', 'Too many redirects');
}

function headerRecord(input: HeadersInit | undefined): Record<string, string> | undefined {
    if (!input) return undefined;
    const out: Record<string, string> = {};
    new Headers(input).forEach((value, key) => {
        out[key] = value;
    });
    return out;
}

export function createDefuddleFetch(options: {
    deadline: number;
    signal?: AbortSignal;
    maxSubrequests?: number;
    maxBytes?: number;
    resolveAddress?: ResolveAddress;
    sendRequest?: SendRequest;
    beforeHop?: (url: URL, resolved: ResolvedAddress) => void;
    onThrottle?: (url: URL, retryAfter: string | null) => void;
}): typeof globalThis.fetch {
    const maxSubrequests = options.maxSubrequests ?? 6;
    const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
    let count = 0;

    // SAFETY: Defuddle invokes options.fetch as a callable function and never uses Bun's fetch.preconnect.
    return (async (input: string | URL | Request, init?: RequestInit) => {
        if (++count > maxSubrequests) {
            throw new LinkReaderError('rate_limited', 'Too many extractor subrequests');
        }
        const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        const headers = headerRecord(
            init?.headers ?? (input instanceof Request ? input.headers : undefined),
        );
        const body =
            typeof init?.body === 'string' || init?.body instanceof Uint8Array
                ? init.body
                : undefined;

        const signals = [options.signal, init?.signal].filter(
            (item): item is AbortSignal => item != null,
        );
        const signal =
            signals.length === 0
                ? undefined
                : signals.length === 1
                  ? signals[0]
                  : AbortSignal.any(signals);

        const result = await safeFetch(url, {
            method,
            headers,
            body,
            deadline: options.deadline,
            signal,
            maxBytes,
            maxRedirects: 3,
            subrequest: true,
            resolveAddress: options.resolveAddress,
            sendRequest: options.sendRequest,
            beforeHop: options.beforeHop,
            onThrottle: options.onThrottle,
        });

        const response = new Response(new Uint8Array(result.body), {
            status: result.status,
            headers: result.headers,
        });
        Object.defineProperty(response, 'url', { value: result.url });
        return response;
    }) as typeof globalThis.fetch;
}
