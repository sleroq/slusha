import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createLinkReader } from './client';
import { isPublicIp, type ResolvedAddress, type SafeFetchResult } from './fetch';
import { createLinkReaderService, type LinkReaderServiceOptions } from './reader';
import { createLinkReaderHandler } from './server';

async function withSocketReader<T>(
    options: LinkReaderServiceOptions,
    run: (read: ReturnType<typeof createLinkReader>) => Promise<T>,
) {
    const directory = await mkdtemp('/tmp/slusha-link-reader-');
    const socket = join(directory, 'reader.sock');
    const service = createLinkReaderService(options);
    const server = Bun.serve({
        unix: socket,
        fetch: createLinkReaderHandler(service),
    });
    try {
        return await run(createLinkReader(socket));
    } finally {
        await server.stop(true);
        await rm(directory, { force: true, recursive: true });
    }
}

async function withHttpServer<T>(handler: http.RequestListener, run: (port: number) => Promise<T>) {
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
        throw new Error('Expected TCP server address');
    }
    try {
        return await run(address.port);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
}

test('reads gzipped articles across redirects, early hints, charsets, and raw markdown', async () => {
    const win1251Title = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]); // "Привет" in windows-1251
    const win1251Body = Buffer.concat([
        Buffer.from('<!doctype html><html><head><meta charset="windows-1251"><title>'),
        win1251Title,
        Buffer.from('</title></head><body><article><h1>'),
        win1251Title,
        Buffer.from('</h1><p>'),
        win1251Title,
        Buffer.from(', world! This is a legacy Russian article body.</p></article></body></html>'),
    ]);

    const hits: string[] = [];
    await withHttpServer(
        (req, res) => {
            const host = req.headers.host;
            const path = req.url ?? '/';
            hits.push(`${host}${path}`);

            if (host === 'short.example' && path === '/go') {
                res.writeHead(302, { Location: 'http://blog.example/post#section-2' });
                res.end();
                return;
            }
            if (host === 'blog.example' && path === '/post') {
                res.writeEarlyHints({ link: '</style.css>; rel=preload; as=style' });
                const html =
                    '<!doctype html><html><head><title>Deep Dive</title></head><body><article><h1>Deep Dive</h1><p>First paragraph of the article with plenty of useful content for extraction.</p><p>Second paragraph concluding the analysis.</p></article></body></html>';
                res.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8',
                    'Content-Encoding': 'gzip',
                });
                res.end(gzipSync(html));
                return;
            }
            if (host === 'legacy.example' && path === '/ru') {
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end(win1251Body);
                return;
            }
            if (host === 'docs.example' && path === '/llms.txt') {
                res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
                res.end('# Guide\n\nPlain markdown document.');
                return;
            }
            if (host === 'bomb.example' && path === '/zip') {
                // Compress 6 MB of zeroes into a few KB to verify decompressed byte cap.
                res.writeHead(200, {
                    'Content-Type': 'text/html',
                    'Content-Encoding': 'gzip',
                });
                res.end(gzipSync(Buffer.alloc(6 * 1024 * 1024, 0x61)));
                return;
            }
            if (host === 'files.example' && path === '/doc.pdf') {
                res.writeHead(200, { 'Content-Type': 'application/pdf' });
                res.end('%PDF-1.7');
                return;
            }
            res.writeHead(404);
            res.end();
        },
        async (port) => {
            async function resolveAddress(): Promise<ResolvedAddress> {
                return { address: '127.0.0.1', family: 4, port };
            }
            await withSocketReader({ resolveAddress }, async (read) => {
                const redirected = JSON.parse(await read('http://short.example/go#ignored'));
                expect(redirected.url).toBe('http://blog.example/post');
                expect(redirected.title).toBe('Deep Dive');
                expect(redirected.text).toContain('First paragraph of the article');
                expect(redirected.nextOffset).toBeNull();

                // Second call hits cache without re-fetching origin.
                const hitCountAfterFirst = hits.length;
                const cached = JSON.parse(await read('http://short.example/go'));
                expect(cached.text).toBe(redirected.text);
                expect(hits.length).toBe(hitCountAfterFirst);

                const russian = JSON.parse(await read('http://legacy.example/ru'));
                expect(russian.title).toBe('Привет');
                expect(russian.text).toContain('Привет, world!');

                const markdown = JSON.parse(await read('http://docs.example/llms.txt'));
                expect(markdown.text).toBe('# Guide\n\nPlain markdown document.');

                const zipBomb = await read('http://bomb.example/zip');
                expect(zipBomb).toContain('too large');

                const pdf = await read('http://files.example/doc.pdf');
                expect(pdf).toContain('does not point to a readable web page');
            });
        },
    );
});

test('extracts complete YouTube captions via Defuddle async fetch and paginates from cache', async () => {
    const requestedUrls: string[] = [];
    const transcriptSegments = Array.from({ length: 140 }, (_, index) => {
        const start = index * 10;
        return `<text start="${start}" dur="10">Segment number ${index + 1} explains how the system handles complete YouTube transcripts reliably.</text>`;
    }).join('');
    const timedTextXml = `<?xml version="1.0" encoding="utf-8"?><transcript>${transcriptSegments}</transcript>`;

    async function sendRequest(
        url: URL,
        _resolved: ResolvedAddress,
        method: string,
        headers: Record<string, string>,
    ): Promise<SafeFetchResult> {
        requestedUrls.push(`${method} ${url.href}`);

        if (url.hostname === 'www.youtube.com' && url.pathname === '/watch') {
            expect(headers.Cookie).toBe('SOCS=CAI');
            const html = `<!doctype html><html><head>
                <title>Long Talk - YouTube</title>
                <script type="application/ld+json">{"@type":"VideoObject","@id":"https://www.youtube.com/watch?v=dQw4w9WgXcQ","name":"Long Talk","author":"Speaker","description":"Full conference talk.","uploadDate":"2026-01-15"}</script>
            </head><body></body></html>`;
            return {
                url: url.href,
                status: 200,
                headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
                body: Buffer.from(html, 'utf8'),
            };
        }

        if (url.hostname === 'www.youtube.com' && url.pathname === '/youtubei/v1/player') {
            return {
                url: url.href,
                status: 200,
                headers: new Headers({ 'content-type': 'application/json' }),
                body: Buffer.from(
                    JSON.stringify({
                        captions: {
                            playerCaptionsTracklistRenderer: {
                                captionTracks: [
                                    {
                                        baseUrl:
                                            'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en',
                                        languageCode: 'en',
                                        name: { simpleText: 'English' },
                                    },
                                ],
                                defaultCaptionTrackIndex: 0,
                            },
                        },
                    }),
                    'utf8',
                ),
            };
        }

        if (url.hostname === 'www.youtube.com' && url.pathname === '/youtubei/v1/next') {
            return {
                url: url.href,
                status: 200,
                headers: new Headers({ 'content-type': 'application/json' }),
                body: Buffer.from('{}', 'utf8'),
            };
        }

        if (url.hostname === 'www.youtube.com' && url.pathname === '/api/timedtext') {
            return {
                url: url.href,
                status: 200,
                headers: new Headers({ 'content-type': 'text/xml; charset=utf-8' }),
                body: Buffer.from(timedTextXml, 'utf8'),
            };
        }

        throw new Error(`Unexpected request: ${url.href}`);
    }

    async function resolveAddress(): Promise<ResolvedAddress> {
        return { address: '93.184.216.34', family: 4 };
    }
    await withSocketReader({ resolveAddress, sendRequest }, async (read) => {
        const videoUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
        const page1 = JSON.parse(await read(videoUrl, { maxChars: 4_000, chatId: 'chat-1' }));
        expect(page1.title).toBe('Long Talk');
        expect(page1.author).toBe('Speaker');
        expect(page1.site).toBe('YouTube');
        expect(page1.text).toContain('Segment number 1 ');
        expect(page1.nextOffset).toBeGreaterThan(0);
        expect(page1.totalChars).toBeGreaterThan(8_000);

        const fetchesAfterPage1 = requestedUrls.length;
        let combined = page1.text;
        let nextOffset: number | null = page1.nextOffset;
        while (nextOffset !== null) {
            const next = JSON.parse(
                await read(videoUrl, { offset: nextOffset, maxChars: 4_000, chatId: 'chat-1' }),
            );
            combined += next.text;
            nextOffset = next.nextOffset;
        }

        expect(combined).toContain('Segment number 140 ');
        expect(combined.length).toBe(page1.totalChars);
        expect(requestedUrls.length).toBe(fetchesAfterPage1);
    });
});

test('blocks internal targets, enforces per-host/chat rate limits, and honors 429 cooldowns', async () => {
    expect(isPublicIp('127.0.0.1')).toBe(false);
    expect(isPublicIp('10.0.0.5')).toBe(false);
    expect(isPublicIp('169.254.169.254')).toBe(false);
    expect(isPublicIp('100.64.0.1')).toBe(false);
    expect(isPublicIp('::1')).toBe(false);
    expect(isPublicIp('::ffff:127.0.0.1')).toBe(false);
    expect(isPublicIp('93.184.216.34')).toBe(true);

    let now = 1_000_000;
    let originCalls = 0;
    async function sendRequest(url: URL): Promise<SafeFetchResult> {
        originCalls++;
        if (url.hostname === 'throttled.example') {
            return {
                url: url.href,
                status: 429,
                headers: new Headers({ 'retry-after': '10' }),
                body: Buffer.alloc(0),
            };
        }
        return {
            url: url.href,
            status: 200,
            headers: new Headers({ 'content-type': 'text/plain' }),
            body: Buffer.from(`Body for ${url.pathname}`),
        };
    }

    async function resolveAddress(host: string): Promise<ResolvedAddress> {
        if (host === 'a.example') return { address: '93.184.216.34', family: 4 };
        if (host === 'b.example') return { address: '93.184.216.35', family: 4 };
        return { address: '93.184.216.36', family: 4 };
    }

    await withSocketReader(
        {
            now: () => now,
            resolveAddress,
            sendRequest,
            hostPerMinute: 2,
            chatPerMinute: 3,
        },
        async (read) => {
            for (const bad of [
                'http://127.0.0.1/secret',
                'https://169.254.169.254/latest/meta-data/',
                'https://10.0.0.1/admin',
                'https://100.64.0.1/tailscale',
                'https://[::1]/local',
                'https://localhost/test',
                'https://db.internal/status',
                'https://printer.local/',
                'https://example.com:8443/custom-port',
                'https://user:pass@example.com/private',
                'file:///etc/passwd',
            ]) {
                expect(await read(bad)).toContain('not supported');
            }

            // Per-host rate limit (2 per minute).
            expect(JSON.parse(await read('https://a.example/1', { chatId: 'c1' })).text).toBe(
                'Body for /1',
            );
            expect(JSON.parse(await read('https://a.example/2', { chatId: 'c1' })).text).toBe(
                'Body for /2',
            );
            expect(await read('https://a.example/3', { chatId: 'c1' })).toContain('rate-limited');

            // Per-chat rate limit (3 per minute across all hosts).
            expect(JSON.parse(await read('https://b.example/1', { chatId: 'c1' })).text).toBe(
                'Body for /1',
            );
            expect(await read('https://b.example/2', { chatId: 'c1' })).toContain('rate-limited');

            // 429 triggers host cooldown without hitting origin again during cooldown.
            const callsBefore429 = originCalls;
            expect(await read('https://throttled.example/1', { chatId: 'c2' })).toContain(
                'rate-limited',
            );
            expect(originCalls).toBe(callsBefore429 + 1);
            expect(await read('https://throttled.example/2', { chatId: 'c2' })).toContain(
                'rate-limited',
            );
            expect(originCalls).toBe(callsBefore429 + 1);

            // After cooldown expires, requests reach origin again.
            now += 11_000;
            expect(await read('https://throttled.example/3', { chatId: 'c2' })).toContain(
                'rate-limited',
            );
            expect(originCalls).toBe(callsBefore429 + 2);
        },
    );
});

test('default article chunks contain 36,000 characters and paginate', async () => {
    const body = 'я'.repeat(40_000);
    await withSocketReader(
        {
            async resolveAddress() {
                return { address: '93.184.216.34', family: 4 };
            },
            async sendRequest(url) {
                return {
                    url: url.href,
                    status: 200,
                    headers: new Headers({ 'content-type': 'text/plain' }),
                    body: Buffer.from(body),
                };
            },
        },
        async (read) => {
            const first = JSON.parse(await read('https://example.com/article'));
            expect(first.text.length).toBe(36_000);
            expect(first.nextOffset).toBe(36_000);
            const second = JSON.parse(
                await read('https://example.com/article', { offset: first.nextOffset }),
            );
            expect(first.text + second.text).toBe(body);
        },
    );
});
