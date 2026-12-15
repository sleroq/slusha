import { expect, test } from 'bun:test';
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { MemoryStorage } from '@earendil-works/pi-durable';
import type { CallToolResult, InitializeResult } from '@earendil-works/pi-mcp';
import { fauxCodemodeCall } from '../agent/codemode-fixture';
import { createAgentSessions, type AgentActions } from '../agent';
import { createSearch } from './index';

class ReopenableMemoryStorage extends MemoryStorage {
    override async close() {}
}

test('durable web search uses keyless Parallel and falls back to Exa', async () => {
    const requests: unknown[] = [];
    const server = Bun.serve({
        port: 0,
        async fetch(request) {
            const { id, method, params } = await request.json();
            function reply(result: InitializeResult | CallToolResult) {
                return Response.json({ jsonrpc: '2.0', id, result });
            }
            if (method === 'initialize') {
                return reply({
                    protocolVersion: params.protocolVersion,
                    capabilities: { tools: {} },
                    serverInfo: { name: 'test', version: '1' },
                });
            }
            if (method === 'notifications/initialized') return new Response(null, { status: 202 });
            const path = new URL(request.url).pathname;
            requests.push({ path, authorization: request.headers.get('authorization'), ...params });
            if (params.arguments.objective === 'invalid') {
                return reply({
                    isError: true,
                    content: [{ type: 'text', text: 'internal error' }],
                });
            }
            if (path === '/parallel' && params.arguments.objective === 'again') {
                return new Response(null, { status: 429 });
            }
            return reply({ content: [{ type: 'text', text: path + ' https://example.com' }] });
        },
    });

    const storage = new ReopenableMemoryStorage();
    const faux = fauxProvider({ provider: 'opencode-go', models: [{ id: 'first' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const actions: AgentActions = {
        async reply() {},
        async react() {},
        async shell() {
            return '';
        },
    };

    const key = { chatId: 1, topicId: 0 };
    let sessions = await createAgentSessions({ storage, actions, models });
    async function run(id: string) {
        return sessions.run(key, {
            eventId: Number(id),
            generation: 0,
            requestId: id,
            model: 'first',
            text: 'search',
        });
    }

    try {
        faux.setResponses([
            (context) => {
                expect(JSON.stringify(context)).not.toContain('web_search');
                return fauxAssistantMessage([]);
            },
        ]);
        await run('1');
        expect(requests).toEqual([]);
        await sessions.close();
        sessions = await createAgentSessions({
            storage,
            models,
            actions: {
                ...actions,
                search: createSearch({
                    parallel: `${server.url}parallel`,
                    exa: `${server.url}exa`,
                }),
            },
        });
        expect(requests).toEqual([]);
        faux.setResponses([
            (context) => {
                const serialized = JSON.stringify(context);
                expect(serialized).toContain('web_search');
                expect(serialized).toContain('query');
                return fauxAssistantMessage(
                    [fauxCodemodeCall('web_search', { query: 'latest news' })],
                    { stopReason: 'toolUse' },
                );
            },
            (context) => {
                const serialized = JSON.stringify(context);
                expect(serialized).toContain('/parallel https://example.com');
                return fauxAssistantMessage([]);
            },
        ]);
        expect((await run('2')).settlement.status).toBe('done');
        expect(requests).toEqual([
            {
                path: '/parallel',
                authorization: null,
                name: 'web_search',
                arguments: { objective: 'latest news', search_queries: ['latest news'] },
            },
        ]);
        faux.setResponses([
            fauxAssistantMessage([fauxCodemodeCall('web_search', { query: 'again' })], {
                stopReason: 'toolUse',
            }),
            (context) => {
                const serialized = JSON.stringify(context);
                expect(serialized).toContain('/exa https://example.com');
                return fauxAssistantMessage([]);
            },
        ]);
        expect((await run('3')).settlement.status).toBe('done');
        expect(requests).toHaveLength(3);
        expect(requests.at(-1)).toEqual({
            path: '/exa',
            authorization: null,
            name: 'web_search_exa',
            arguments: { objective: 'again', query: 'again' },
        });
        faux.setResponses([
            fauxAssistantMessage([fauxCodemodeCall('web_search', { query: 'invalid' })], {
                stopReason: 'toolUse',
            }),
            (context) => {
                expect(JSON.stringify(context)).toContain('Parallel and Exa both failed');
                expect(JSON.stringify(context)).not.toContain('internal error');
                return fauxAssistantMessage([]);
            },
        ]);
        expect((await run('4')).settlement.status).toBe('done');
    } finally {
        await sessions.close();
        await server.stop();
    }
});
