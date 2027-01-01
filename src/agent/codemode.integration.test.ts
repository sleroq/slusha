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
                expect(getCurrentSystemPrompt(context.messages).includes('~/memory.md')).toBe(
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
                return fauxAssistantMessage([]);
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
             const expectedTools = 'digest,history,load_skill,random,react,send_dm,send_reply,shell,skip,timezone,url,web_search';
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
            'Codemode allows at most 8 calls per script. Call 9 was rejected.',
            { isError: true },
        );
        expect(calls.slice(6).every((call) => call === 'history:batch')).toBe(true);
        expect(calls.length).toBeLessThanOrEqual(14);

        const script = "return 'at limit'; //".padEnd(16_384, 'x');
        await runScript(script, 'at limit');
        await runScript(
            script + 'x',
            'Codemode script is too large: 16385 characters (maximum 16384)',
            {
                isError: true,
            },
        );
        await runScript(
            `await tools.history({ query: 'x'.repeat(8181) });`,
            'Codemode call 1 arguments are too large: 8193 JSON characters (maximum 8192)',
            { isError: true },
        );

        await runScript(`// @options: {"timeout_ms": 200}\nwhile (true) {}`, 'Script timed out', {
            isError: true,
        });
        await runScript(
            `
            const bytes = new TextEncoder().encode('Привет 👋');
            const decoded = new TextDecoder().decode(Uint8Array.fromBase64(bytes.toBase64()));
            if (decoded !== 'Привет 👋') throw Error('UTF-8');
            const hash = await tools.digest({ algorithm: 'sha256', data: '616263', encoding: 'hex' });
            if (hash !== 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad') throw Error(hash);
            const random = await tools.random({ bytes: 16 });
            if (!/^[0-9a-f]{32}$/.test(random) || (await tools.random({})).length !== 36) throw Error(random);
            const link = await tools.url({
                url: '/a?x=1&ad=spam', base: 'https://example.org', remove: ['ad'], append: [['x', 'a b']]
            });
            if (link.href !== 'https://example.org/a?x=1&x=a+b' || link.params[1][1] !== 'a b') throw Error(link.href);
            return await tools.timezone({ at: '2027-07-01T10:00', from: 'Europe/Paris', to: 'Asia/Tokyo' });
        `,
            '2027-07-01T17:00:00+09:00',
            { shellEnabled: false },
        );
        await runScript(
            `return await tools.digest({algorithm:'sha512', data:'01g0', encoding:'hex'});`,
            'Invalid hex',
            { isError: true },
        );
        await runScript(
            `try {
                await tools.timezone({ at: '2027-03-28T02:30', from: 'Europe/Paris' });
            } catch { return 'DST gap rejected'; }`,
            'DST gap rejected',
        );
    } finally {
        await sessions.close();
    }
});

test('skills advertise metadata and load the body on demand without sandbox shell access', async () => {
    const faux = fauxProvider({ provider: 'opencode-go', models: [{ id: 'model' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const sessions = await createAgentSessions({
        storage: new MemoryStorage(),
        models,
        actions: {
            async reply() {},
            async react() {},
            async shell() {
                throw new Error('Skills should not use the chat sandbox');
            },
        },
    });
    const key = { chatId: 123, topicId: 0 };
    function run(eventId: number, text: string) {
        return sessions.run(key, {
            eventId,
            generation: 0,
            requestId: `skills-${eventId}`,
            model: 'model',
            text,
            shellEnabled: false,
            instructions: 'Custom personality',
        });
    }

    try {
        faux.setResponses([
            ({ messages }) => {
                const prompt = getCurrentSystemPrompt(messages);
                expect(prompt).toContain('Custom personality');
                expect(prompt).toContain('about-slusha: Use when someone asks about Slusha');
                expect(JSON.stringify(messages)).not.toContain('@slushaquotes');
                return fauxAssistantMessage([]);
            },
            () =>
                fauxAssistantMessage(
                    [
                        fauxToolCall('codemode', {
                            code: 'return await tools.load_skill({ name: "about-slusha" });',
                        }),
                    ],
                    { stopReason: 'toolUse' },
                ),
            ({ messages }) => {
                const result = messages.at(-1);
                if (result?.role !== 'toolResult') throw new Error('Missing tool result');
                expect(result.isError).toBe(false);
                expect(JSON.stringify(result.content)).toContain('@slushaquotes');
                expect(JSON.stringify(result.content)).toContain('Отвечай своими словами');
                return fauxAssistantMessage([]);
            },
        ]);
        expect((await run(1, 'привет')).settlement.status).toBe('done');
        expect((await run(2, 'у тебя есть канал?')).settlement.status).toBe('done');
        expect(faux.state.callCount).toBe(3);
    } finally {
        await sessions.close();
    }
});

test('only successful terminal-action codemode rounds terminate generation', async () => {
    const faux = fauxProvider({ provider: 'opencode-go', models: [{ id: 'model' }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const sent: string[] = [];
    const sessions = await createAgentSessions({
        storage: new MemoryStorage(),
        models,
        actions: {
            async reply(_key, { text }) {
                if (text === 'fail') throw new Error('delivery failed');
                sent.push(text);
            },
            async react() {},
            async shell() {
                return 'data';
            },
        },
    });

    const key = { chatId: 123, topicId: 0 };
    const cases = [
        { scripts: ['await tools.skip({});'], requests: 1 },
        { scripts: ["await tools.skip({}); throw new Error('failed');"], requests: 2 },
        { scripts: ["await tools.send_reply({text:'ok'});"], requests: 1 },
        { scripts: ["try { await tools.send_reply({text:'fail'}); } catch {}"], requests: 2 },
        {
            scripts: ["await tools.send_reply({text:'ok'}); throw new Error('script failed');"],
            requests: 2,
        },
        {
            scripts: ["await tools.shell({command:'x'}); await tools.send_reply({text:'ok'});"],
            requests: 2,
        },
        { scripts: ["return 'no calls';"], requests: 2 },
        {
            scripts: [
                "await tools.send_reply({text:'a'});",
                "return await tools.shell({command:'x'});",
            ],
            requests: 2,
        },
        {
            scripts: ["await tools.send_reply({text:'b'});", "await tools.send_reply({text:'c'});"],
            requests: 1,
        },
    ];
    try {
        for (const [index, item] of cases.entries()) {
            const before = faux.state.callCount;
            faux.setResponses([
                fauxAssistantMessage(
                    item.scripts.map((code) => fauxToolCall('codemode', { code })),
                    { stopReason: 'toolUse' },
                ),
                fauxAssistantMessage([]),
            ]);
            const result = await sessions.run(key, {
                eventId: index + 1,
                generation: 0,
                requestId: `delivery-${index}`,
                model: 'model',
                text: 'reply',
            });
            expect(result.settlement.status).toBe('done');
            expect(faux.state.callCount - before).toBe(item.requests);
        }
        expect(sent).toContain('b');
        expect(sent).toContain('c');
    } finally {
        await sessions.close();
    }
});

test('read_link delivers a full unicode default chunk through codemode', async () => {
    const faux = fauxProvider({ provider: 'opencode-go', models: [{ id: 'model' }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const page = JSON.stringify({ text: 'я'.repeat(36_000), nextOffset: 36_000 });
    const sessions = await createAgentSessions({
        storage: new MemoryStorage(),
        models,
        actions: {
            async reply() {},
            async react() {},
            async shell() {
                return '';
            },
            async readLink() {
                return page;
            },
        },
    });

    try {
        faux.setResponses([
            fauxAssistantMessage(
                [
                    fauxToolCall('codemode', {
                        code: "return await tools.read_link({linkRef:'l1'});",
                    }),
                ],
                { stopReason: 'toolUse' },
            ),
            (context) => {
                const result = context.messages.at(-1);
                expect(result?.role).toBe('toolResult');
                expect(JSON.stringify(result)).toContain('я'.repeat(36_000));
                return fauxAssistantMessage([]);
            },
        ]);
        const result = await sessions.run(
            { chatId: 1, topicId: 0 },
            {
                eventId: 1,
                generation: 0,
                requestId: 'read',
                model: 'model',
                text: 'read',
                canReadLinks: true,
            },
        );
        expect(result.settlement.status).toBe('done');
    } finally {
        await sessions.close();
    }
});

test('inspect_message returns images only to vision models, with three previews per turn', async () => {
    const faux = fauxProvider({
        provider: 'opencode-go',
        models: [
            { id: 'vision', input: ['text', 'image'] },
            { id: 'text-only', input: ['text'] },
        ],
    });

    const models = createModels();
    models.setProvider(faux.provider);
    const key = { chatId: -234, topicId: 7 };
    let eventId = 1;
    const sessions = await createAgentSessions({
        storage: new MemoryStorage(),
        models,
        actions: {
            async shell() {
                return '';
            },
            async reply() {},
            async react() {},
            async inspectMessage(scope, input, { supportsImages, reservePreview }) {
                expect(scope).toEqual(key);
                expect(input).toEqual({ targetRef: 'm42', includeMedia: true });
                if (!supportsImages) return { metadata: 'metadata only' };
                if (!(await reservePreview(eventId))) return { metadata: 'limit reached' };
                return {
                    metadata: 'photo metadata',
                    preview: { data: '/9j/2Q==', mimeType: 'image/jpeg' },
                };
            },
        },
    });

    const call = 'tools.inspect_message({ targetRef: "m42", includeMedia: true })';
    function script(code: string) {
        return fauxAssistantMessage(
            [
                fauxToolCall('codemode', {
                    code: `function show(result) { text(result.metadata); if (result.preview) image(result.preview); }\n${code}`,
                }),
            ],
            { stopReason: 'toolUse' },
        );
    }
    function run(model = 'vision') {
        return sessions.run(key, {
            eventId,
            generation: 0,
            requestId: `inspect-${eventId}`,
            model,
            text: 'Find my bicycle picture',
        });
    }
    function previewCount(message: ReturnType<typeof getResult>) {
        return message.content.filter((block) => block.type === 'image').length;
    }
    function getResult(messages: readonly import('@earendil-works/pi-ai').Message[]) {
        const result = messages.at(-1);
        if (result?.role !== 'toolResult') throw new Error('Missing tool result');
        return result;
    }

    try {
        faux.setResponses([
            () => script(`(await Promise.all([${call}, ${call}, ${call}])).forEach(show)`),
            ({ messages }) => {
                const result = getResult(messages);
                expect(previewCount(result)).toBe(3);
                expect(JSON.stringify(result)).toContain('photo metadata');
                return script(`show(await ${call})`);
            },
            ({ messages }) => {
                const result = getResult(messages);
                expect(previewCount(result)).toBe(0);
                expect(JSON.stringify(result)).toContain('limit reached');
                return fauxAssistantMessage([]);
            },
        ]);
        expect((await run()).settlement.status).toBe('done');
        eventId++;

        faux.setResponses([
            () => script(`show(await ${call})`),
            ({ messages }) => {
                expect(previewCount(getResult(messages))).toBe(1);
                return fauxAssistantMessage([]);
            },
        ]);
        expect((await run()).settlement.status).toBe('done');
        eventId++;

        faux.setResponses([
            () => script(`show(await ${call})`),
            ({ messages }) => {
                const result = getResult(messages);
                expect(previewCount(result)).toBe(0);
                expect(JSON.stringify(result)).toContain('metadata only');
                return fauxAssistantMessage([]);
            },
        ]);
        expect((await run('text-only')).settlement.status).toBe('done');
    } finally {
        await sessions.close();
    }
});
