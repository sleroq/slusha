import { expect, test } from 'bun:test';
import { join } from 'node:path';
import {
    createModels,
    fauxProvider,
    fauxAssistantMessage,
    fauxText,
    getCurrentSystemPrompt,
    type Message,
} from '@earendil-works/pi-ai';
import { MemoryStorage } from '@earendil-works/pi-durable';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { createDb } from '../db/client';
import { fauxCodemodeCall } from './codemode-fixture';
import { createAgentSessions, PostgresStorage, type AgentActions } from './index';

const databaseUrl = process.env.TEST_DATABASE_URL;

class ReopenableMemoryStorage extends MemoryStorage {
    override async close() {}
}

test('persists context, deduplicates submissions, switches models and delegates tools', async () => {
    const storage = new ReopenableMemoryStorage();

    const faux = fauxProvider({
        provider: 'opencode-go',
        models: [{ id: 'first' }, { id: 'second' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const calls: unknown[] = [];
    const actions: AgentActions = {
        async reply(key, args) {
            calls.push([key, args]);
            return 'sent';
        },
        async react() {},
        async shell() {
            return 'ok';
        },
    };
    const key = { chatId: -123, topicId: 7 };
    let sessions = await createAgentSessions({ storage, actions, models });
    try {
        await sessions.append(key, {
            id: 42,
            generation: 0,
            text: 'm42 prior',
            images: [{ data: 'YWJj', mimeType: 'image/png' }],
        });
        await sessions.append(key, { id: 42, generation: 0, text: 'duplicate' });
        expect(faux.state.callCount).toBe(0);
        await sessions.close();
        sessions = await createAgentSessions({ storage, actions, models });
        expect(sessions.discovered).toEqual([key]);
        await sessions.close();

        const approved: (typeof key)[] = [];
        sessions = await createAgentSessions({
            storage,
            actions,
            models,
            recoverOnStartup: (found) => {
                approved.push(found);
                return 'one';
            },
        });
        expect(approved).toEqual([]);
        faux.setResponses([
            (context, _options, _state, model) => {
                expect(model.id).toBe('first');
                expect(JSON.stringify(context.messages)).toContain('m42 prior');
                expect(JSON.stringify(context.messages)).not.toContain('Telegram message ref');
                expect(JSON.stringify(context.messages)).toContain('YWJj');
                expect(JSON.stringify(context.messages)).not.toContain('duplicate');
                return fauxAssistantMessage(
                    [fauxCodemodeCall('send_reply', { targetRef: '42', text: 'hello' })],
                    { stopReason: 'toolUse' },
                );
            },
            fauxAssistantMessage([fauxText('done')]),
        ]);
        const result = await sessions.run(key, {
            eventId: 1,
            generation: 0,
            requestId: 'one',
            model: 'first',
            text: 'respond',
        });
        expect(result.settlement.status).toBe('done');
        expect(calls).toEqual([[key, { targetRef: '42', text: 'hello' }]]);
        expect(Object.keys(result.cumulativeUsage.models)).toContain('opencode-go/first');
        const before = faux.state.callCount;
        await sessions.run(key, {
            eventId: 1,
            generation: 0,
            requestId: 'one',
            model: 'first',
            text: 'respond',
        });
        expect(faux.state.callCount).toBe(before);
        faux.setResponses([
            (context, _options, _state, model) => {
                expect(model.id).toBe('second');
                expect(JSON.stringify(context.messages)).toContain('prior');
                return fauxAssistantMessage('done');
            },
        ]);
        await sessions.run(key, {
            eventId: 1,
            generation: 0,
            requestId: 'two',
            model: 'second',
            text: 'again',
        });
        await sessions.reset(key);
        faux.setResponses([
            (context) => {
                expect(JSON.stringify(context.messages)).not.toContain('prior');
                return fauxAssistantMessage('done');
            },
        ]);
        await sessions.run(key, {
            eventId: 1,
            generation: 0,
            requestId: 'three',
            model: 'first',
            text: 'new',
        });
    } finally {
        await sessions.close();
    }
});

test.skipIf(!databaseUrl).each([false, true])(
    'startup recovery %s controls an interrupted persisted run',
    async (allowed) => {
        if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');
        const schema = `agent_recovery_${crypto.randomUUID().replaceAll('-', '')}`;
        const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
        await admin.unsafe(`CREATE SCHEMA ${schema}`);
        const url = new URL(databaseUrl);
        url.searchParams.set('options', `-c search_path=${schema}`);
        const { db, sql, close } = createDb(url.toString());
        let sessions: Awaited<ReturnType<typeof createAgentSessions>> | undefined;
        try {
            await migrate(db, {
                migrationsFolder: join(import.meta.dir, '../db/migrations'),
                migrationsSchema: schema,
            });
            const child = Bun.spawn(
                [
                    process.execPath,
                    new URL('./recovery-fixture.ts', import.meta.url).pathname,
                    url.toString(),
                ],
                {
                    stdout: 'pipe',
                    stderr: 'pipe',
                },
            );
            const reader = child.stdout.getReader();
            try {
                const signal = await reader.read();
                expect(new TextDecoder().decode(signal.value)).toContain('model-started');
            } finally {
                child.kill('SIGKILL');
                await child.exited;
                reader.releaseLock();
            }

            const faux = fauxProvider({ provider: 'opencode-go', models: [{ id: 'first' }] });
            const models = createModels();
            models.setProvider(faux.provider);
            const replies: string[] = [];
            const actions: AgentActions = {
                async reply(_key, args) {
                    replies.push(args.text);
                },
                async react() {},
                async shell() {
                    return 'ok';
                },
            };
            const key = { chatId: -123, topicId: 7 };
            if (allowed) {
                faux.setResponses([
                    fauxAssistantMessage(
                        [fauxCodemodeCall('send_reply', { targetRef: 'm42', text: 'old reply' })],
                        { stopReason: 'toolUse' },
                    ),
                    fauxAssistantMessage('done'),
                ]);
            } else {
                faux.setResponses([fauxAssistantMessage([])]);
            }
            const storage = await PostgresStorage.open(sql);
            sessions = await createAgentSessions({
                storage,
                actions,
                models,
                recoverOnStartup: async (_key, hasVisibleEvent) => {
                    expect(await hasVisibleEvent([1])).toBe(true);
                    expect(await hasVisibleEvent([2])).toBe(false);
                    if (allowed) return 'old';
                    return undefined;
                },
            });
            if (allowed) {
                const old = await sessions.run(key, {
                    eventId: 1,
                    generation: 0,
                    requestId: 'old',
                    model: 'first',
                    text: 'old request',
                });
                expect(old.settlement.status).toBe('done');
                expect(replies).toEqual(['old reply']);
                expect(faux.state.callCount).toBe(1);
            } else {
                const fresh = await sessions.run(key, {
                    eventId: 1,
                    generation: 0,
                    requestId: 'new',
                    model: 'first',
                    text: 'fresh request',
                });
                expect(fresh.settlement.status).toBe('done');
                expect(replies).toEqual([]);
                expect(faux.state.callCount).toBe(1);
                faux.setResponses([fauxAssistantMessage([])]);
                const old = await sessions.run(key, {
                    eventId: 1,
                    generation: 0,
                    requestId: 'old',
                    model: 'first',
                    text: 'old request',
                });
                expect(old.settlement.status).toBe('done');
                expect(faux.state.callCount).toBe(2);
            }
        } finally {
            await sessions?.close();
            await close();
            await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
            await admin.end();
        }
    },
);

test('behavior prompts are durable, append only on change, and reset with the session', async () => {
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
    const requests: Message[][] = [];

    async function run(id: string, instructions: string) {
        faux.setResponses([
            ({ messages }) => {
                requests.push([...messages]);
                return fauxAssistantMessage([]);
            },
        ]);
        const result = await sessions.run(key, {
            eventId: Number(id),
            generation: 0,
            requestId: id,
            model: 'first',
            text: id,
            instructions,
        });
        expect(result.settlement.status).toBe('done');
    }
    try {
        await run('1', 'first prompt');
        await sessions.close();
        sessions = await createAgentSessions({ storage, actions, models });
        await run('2', 'first prompt');
        await run('3', 'second prompt');
        await run('3', 'different retry prompt');
        await run('4', 'first prompt');

        await sessions.reset(key);
        await run('5', 'first prompt');

        expect(requests).toHaveLength(5);
        const [initial, unchanged, changed, reverted, reset] = requests;
        expect(getCurrentSystemPrompt(initial)).toContain('first prompt');
        expect(getCurrentSystemPrompt(unchanged)).toBe(getCurrentSystemPrompt(initial));
        expect(getCurrentSystemPrompt(changed)).toContain('second prompt');
        expect(getCurrentSystemPrompt(changed)).not.toContain('first prompt');
        expect(getCurrentSystemPrompt(reverted)).toBe(getCurrentSystemPrompt(initial));
        expect(getCurrentSystemPrompt(reset)).toBe(getCurrentSystemPrompt(initial));

        // Previously sent messages are an exact prefix; each change adds one system update.
        for (const [previous, next, roles] of [
            [initial, unchanged, ['assistant', 'user']],
            [unchanged, changed, ['assistant', 'user', 'system']],
            [changed, reverted, ['assistant', 'user', 'system']],
        ] as const) {
            expect(next.slice(0, previous.length)).toEqual(previous);
            expect(next.slice(previous.length).map(({ role }) => role)).toEqual([...roles]);
        }
        expect(reset.map(({ role }) => role)).toEqual(initial.map(({ role }) => role));
    } finally {
        await sessions.close();
    }
});

test('bounds large tool outputs and isolates conversations and usage in shared Harness', async () => {
    const storage = new MemoryStorage();
    const faux = fauxProvider({ provider: 'opencode-go', models: [{ id: 'first' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const bigOutput = `START-${'a'.repeat(30_000)}-END\nExit code: 0`;
    const actions: AgentActions = {
        async reply() {},
        async react() {},
        async shell() {
            return bigOutput;
        },
    };
    const sessions = await createAgentSessions({
        storage,
        actions,
        models,
    });
    const firstKey = { chatId: 1, topicId: 0 };
    const secondKey = { chatId: 2, topicId: 0 };
    let toolOutput = '';
    try {
        faux.setResponses([
            fauxAssistantMessage([fauxCodemodeCall('shell', { command: 'big' })], {
                stopReason: 'toolUse',
            }),
            (context) => {
                const result = context.messages.at(-1);
                if (result?.role !== 'toolResult') throw new Error('Missing tool result');
                toolOutput = JSON.stringify(result.content);
                return fauxAssistantMessage('done');
            },
        ]);
        const firstRun = await sessions.run(firstKey, {
            eventId: 1,
            generation: 0,
            requestId: 'big-1',
            model: 'first',
            text: 'run big command',
        });
        expect(toolOutput).toContain('START-');
        expect(toolOutput).toContain('-END');
        expect(toolOutput).toContain('Exit code: 0');
        expect(toolOutput).toContain('truncated');
        expect(toolOutput.length).toBeLessThan(25_000);

        let secondContext = '';
        faux.setResponses([
            (context) => {
                secondContext = JSON.stringify(context.messages);
                return fauxAssistantMessage('done');
            },
        ]);
        const secondRun = await sessions.run(secondKey, {
            eventId: 2,
            generation: 0,
            requestId: 'chat-2',
            model: 'first',
            text: 'hello second chat',
        });
        expect(secondContext).not.toContain('run big command');
        expect(await sessions.usage(firstKey)).toEqual(firstRun.cumulativeUsage);
        expect(await sessions.usage(secondKey)).toEqual(secondRun.cumulativeUsage);
        expect(secondRun.cumulativeUsage.models['opencode-go/first']?.output).not.toBe(
            firstRun.cumulativeUsage.models['opencode-go/first']?.output,
        );

        let reopenedContext = '';
        faux.setResponses([
            (context) => {
                reopenedContext = JSON.stringify(context.messages);
                return fauxAssistantMessage('done');
            },
        ]);
        await sessions.run(firstKey, {
            eventId: 3,
            generation: 0,
            requestId: 'reopen-1',
            model: 'first',
            text: 'still remember?',
        });
        expect(reopenedContext).toContain('run big command');
        expect(reopenedContext).not.toContain('hello second chat');
    } finally {
        await sessions.close();
    }
});
