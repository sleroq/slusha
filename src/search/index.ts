import { McpClient, StreamableHttpTransport, toLlmContent } from '@earendil-works/pi-mcp';

const endpoints = {
    parallel: 'https://mcp.parallel.ai/mcp?tools=web_search',
    exa: 'https://mcp.exa.ai/mcp?tools=web_search_exa',
};

async function search(
    url: string,
    tool: 'web_search' | 'web_search_exa',
    query: string,
    signal?: AbortSignal,
) {
    signal?.throwIfAborted();
    const client = new McpClient({ name: 'slusha', version: '1.0.0', requestTimeoutMs: 15_000 });
    function close() {
        void client.close();
    }
    signal?.addEventListener('abort', close, { once: true });
    try {
        await client.connect(new StreamableHttpTransport({ url, openGetStream: false }));
        const args =
            tool === 'web_search'
                ? { objective: query, search_queries: [query] }
                : { objective: query, query };
        const result = await client.callTool(tool, args, { signal });
        if (result.isError) throw new Error('Search tool failed');
        const text = toLlmContent(result)
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join('\n\n')
            .trim();
        if (!text) throw new Error('Empty search response');
        return text;
    } finally {
        signal?.removeEventListener('abort', close);
        await client.close();
    }
}

export function createSearch(urls = endpoints) {
    return async ({ query }: { query: string }, signal?: AbortSignal) => {
        try {
            return await search(urls.parallel, 'web_search', query, signal);
        } catch {
            signal?.throwIfAborted();
        }
        try {
            return await search(urls.exa, 'web_search_exa', query, signal);
        } catch {
            signal?.throwIfAborted();
            throw new Error('Web search unavailable: Parallel and Exa both failed');
        }
    };
}
