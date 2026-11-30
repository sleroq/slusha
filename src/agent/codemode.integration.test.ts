import { expect, test } from 'bun:test';
import {
    createModels,
    fauxAssistantMessage,
    fauxProvider,
    fauxToolCall,
    getCurrentSystemPrompt,
    getCurrentTools,
} from '@earendil-works/pi-ai';
import { MemoryStorage } from '@earendil-works/pi-durable';
import { createAgentSessions } from './index';

test('Codemode is the only model-facing tool and chains scoped actions', async () => {
    const faux = fauxProvider({ provider: 'opencode-go', models: [{ id: 'model' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const key = { chatId: -123, topicId: 7 };
    const calls: string[] = [];
    const sessions = await createAgentSessions({
        storage: new MemoryStorage(),
        models,
        actions: {
            async shell(scope, { command }) {
                expect(scope).toEqual(key);
                calls.push(`shell:${command}`);
                return 'workspace result';
            },
            async reply(scope, { targetRef, text }) {
                expect(scope).toEqual(key);
                calls.push(`reply:${targetRef}:${text}`);
            },
            async react(scope, { targetRef, emoji }) {
                expect(scope).toEqual(key);
                calls.push(`react:${targetRef}:${emoji}`);
            },
            async history(scope, { aroundRef, query }) {
                expect(scope).toEqual(key);
                calls.push(`history:${aroundRef ?? query}`);
                return aroundRef ? 'selected context' : 'm42\nintermediate only';
            },
            async search({ query }) {
                calls.push(`search:${query}`);
                return 'search result';
            },
        },
    });

    let eventId = 0;
    async function runScript(
        code: string,
        expected: string,
        { isError = false, shellEnabled = true } = {},
    ) {
        faux.setResponses([
            (context) => {
                expect(getCurrentTools(context.messages).map((tool) => tool.name)).toEqual([
                    'codemode',
                ]);
                expect(getCurrentSystemPrompt(context.messages).includes('/memory.md')).toBe(
                    shellEnabled,
                );
                return fauxAssistantMessage([fauxToolCall('codemode', { code })], {
                    stopReason: 'toolUse',
                });
            },
            (context) => {
                const result = context.messages.at(-1);
                if (result?.role !== 'toolResult') throw new Error('Missing tool result');
                expect(JSON.stringify(result.content)).toContain(expected);
                expect(result.isError).toBe(isError);
                expect(JSON.stringify(result.content)).not.toContain('intermediate only');
                return fauxAssistantMessage('done');
            },
        ]);
        eventId++;
        const run = await sessions.run(key, {
            eventId,
            generation: 0,
            requestId: `codemode-${eventId}`,
            model: 'model',
            text: 'Run the Codemode integration check',
            shellEnabled,
        });
        expect(run.settlement).toMatchObject({ status: 'done' });
    }

    try {
        await runScript(
            `if ([typeof process, typeof require, typeof fetch, typeof Bun, typeof models,
                  typeof WebAssembly, typeof setTimeout].some(type => type !== 'undefined')) {
                 throw new Error('Unexpected host capability');
             }
             const expectedTools = 'history,react,send_dm,send_reply,shell,web_search';
             if (Object.keys(tools).sort().join(',') !== expectedTools
                 || ALL_TOOLS.map(tool => tool.name).sort().join(',') !== expectedTools) {
                 throw new Error('Unexpected tool capability');
             }
             const [matches, search] = await Promise.all([
                 tools.history({ query: 'find the ref' }), tools.web_search({ query: 'public info' })
             ]);
             const ref = matches.split('\\n')[0];
             const context = await tools.history({ aroundRef: ref });
             const file = await tools.shell({ command: 'cat notes.txt' });
             await tools.send_reply({ targetRef: ref, text: file });
             await tools.react({ targetRef: ref, emoji: '👍' });
             return context + ' / ' + search;`,
            'selected context / search result',
        );
        expect(calls.slice(0, 2).sort()).toEqual(['history:find the ref', 'search:public info']);
        expect(calls.slice(2)).toEqual([
            'history:m42',
            'shell:cat notes.txt',
            'reply:m42:workspace result',
            'react:m42:👍',
        ]);
        await runScript(
            `await tools.shell({ command: 'cat notes.txt' });`,
            'tools.shell does not exist',
            { shellEnabled: false, isError: true },
        );

        await runScript(
            `await Promise.all(Array.from({ length: 9 }, () => tools.history({ query: 'batch' })));`,
            'Codemode allows at most 8 calls',
            { isError: true },
        );
        expect(calls.slice(6).every((call) => call === 'history:batch')).toBe(true);
        expect(calls.length).toBeLessThanOrEqual(14);

        await runScript(`// @options: {"timeout_ms": 200}\nwhile (true) {}`, 'Script timed out', {
            isError: true,
        });
        await runScript(`return 'still responsive';`, 'still responsive');
    } finally {
        await sessions.close();
    }
});
