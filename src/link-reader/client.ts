import { isAbsolute } from 'node:path';
import { z } from 'zod';
import type { ReadRequest } from './reader';

const readResultSchema = z.object({
    url: z.string(),
    title: z.string(),
    author: z.string().optional(),
    site: z.string().optional(),
    published: z.string().optional(),
    text: z.string(),
    offset: z.number().int().nonnegative(),
    totalChars: z.number().int().nonnegative(),
    nextOffset: z.number().int().positive().nullable(),
});

const errorBodySchema = z.object({
    code: z.string().optional(),
    error: z.string().optional(),
});

export type LinkReadOptions = {
    offset?: number;
    maxChars?: number;
    chatId?: string;
    signal?: AbortSignal;
};

function errorMessage(status: number, code?: string): string {
    if (code === 'unsupported_url' || status === 400) {
        return 'This link is not supported by the link reader.';
    }
    if (code === 'rate_limited' || status === 429) {
        return 'The link reader is temporarily rate-limited for this site or chat. Try again shortly.';
    }
    if (code === 'busy' || status === 503) {
        return 'The link reader is busy right now. Try again shortly.';
    }
    if (code === 'timeout' || status === 504) {
        return 'The page timed out while being fetched.';
    }
    if (code === 'too_large' || status === 413) {
        return 'This page is too large for the link reader to download.';
    }
    if (code === 'unsupported_content' || status === 415) {
        return 'This link does not point to a readable web page or text document.';
    }
    if (code === 'empty_page' || status === 422) {
        return 'The link reader could not extract any readable text from this page.';
    }
    return 'The link reader could not retrieve this page.';
}

export function createLinkReader(socket: string) {
    if (!isAbsolute(socket)) throw new Error('LINK_READER_SOCKET must be an absolute path');
    return async (url: string, options: LinkReadOptions = {}): Promise<string> => {
        const timeout = AbortSignal.timeout(18_000);
        const payload: ReadRequest = { url };
        if (options.offset !== undefined) payload.offset = options.offset;
        if (options.maxChars !== undefined) payload.maxChars = options.maxChars;
        if (options.chatId !== undefined) payload.chatId = options.chatId;

        try {
            const response = await fetch('http://localhost/read', {
                unix: socket,
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload),
                redirect: 'error',
                signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
            });
            if (!response.ok) {
                const parsedError = errorBodySchema.safeParse(
                    await response.json().catch(() => undefined),
                );
                return errorMessage(response.status, parsedError.data?.code);
            }
            return JSON.stringify(readResultSchema.parse(await response.json()));
        } catch {
            return 'The link reader could not retrieve this page.';
        }
    };
}
