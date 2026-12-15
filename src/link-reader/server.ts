import { lstatSync, unlinkSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { LinkReaderError } from './fetch';
import { createLinkReaderService, type LinkReaderService } from './reader';

const readRequestSchema = z.object({
    url: z.string().min(1).max(2048),
    offset: z.number().int().nonnegative().optional(),
    maxChars: z.number().int().positive().optional(),
    chatId: z.string().min(1).max(64).optional(),
});

async function readRequestPayload(request: Request) {
    if (!request.body) throw new Error('body');
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > 4096) throw new Error('body');
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    return readRequestSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

export function createLinkReaderHandler(service: LinkReaderService) {
    return async function handle(request: Request): Promise<Response> {
        const path = new URL(request.url).pathname;
        if (request.method === 'GET' && path === '/healthz') return new Response('ok');
        if (request.method !== 'POST' || path !== '/read') {
            return Response.json({ error: 'Not found' }, { status: 404 });
        }

        let parsed: z.infer<typeof readRequestSchema>;
        try {
            parsed = await readRequestPayload(request);
        } catch {
            return Response.json(
                { code: 'invalid_request', error: 'Invalid request' },
                { status: 400 },
            );
        }

        try {
            return Response.json(await service.read(parsed, request.signal));
        } catch (error) {
            if (error instanceof LinkReaderError) {
                return Response.json(
                    { code: error.code, error: error.message },
                    { status: error.status },
                );
            }
            return Response.json(
                { code: 'fetch_failed', error: 'Unable to read URL' },
                { status: 502 },
            );
        }
    };
}

if (import.meta.main) {
    const socket = process.env.LINK_READER_SOCKET;
    if (!socket || !isAbsolute(socket)) {
        throw new Error('LINK_READER_SOCKET must be an absolute path');
    }

    // The deployment gives this single worker its own socket directory. A crash can leave the inode behind.
    const previous = lstatSync(socket, { throwIfNoEntry: false });
    if (previous) {
        if (!previous.isSocket()) throw new Error('LINK_READER_SOCKET is not a socket');
        unlinkSync(socket);
    }
    process.umask(0o077);

    const service = createLinkReaderService();
    Bun.serve({
        unix: socket,
        fetch: createLinkReaderHandler(service),
    });
}
