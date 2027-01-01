import { test, expect, spyOn } from 'bun:test';
import {
    createModels,
    fauxAssistantMessage,
    fauxProvider,
    fauxToolCall,
    getCurrentSystemPrompt,
} from '@earendil-works/pi-ai';
import { MemoryStorage } from '@earendil-works/pi-durable';
import { sign } from '@tma.js/init-data-node/web';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import {
    adminOnlySettingKeys,
    configResponseSchema,
    isAdminOnlySetting,
    modelKeys,
    promptKeys,
    skillSettingKey,
    type ConfigOperation,
    type ConfigScope,
} from '../../shared/config-contract';
import { createAgentSessions } from '../agent';
import { loadBundledSkills } from '../agent/skills';
import { createBudgets } from '../bot/budget';
import { createRuns } from '../bot/runs';
import { createDb } from '../db/client';
import { createConfigHandler, createSettings } from './index';

const databaseUrl = process.env.SETTINGS_TEST_DATABASE_URL;
const adminOnlyTestValues = {
    'ai.model': 'c',
    'ai.characterNamesModel': 'c',
    'ai.stickerDescriptionModel': 'c',
    'ai.transcriptionModel': 'c',
    'ai.reasoningLevel': 'high',
    'ai.characterNamesReasoningLevel': 'max',
    'ai.prompt': 'Character prompt',
    'ai.prePrompt': 'System prompt',
    'ai.privateChatPromptAddition': 'Private chat instructions',
    'ai.groupChatPromptAddition': 'Group chat instructions',
    'ai.commentsPromptAddition': 'Comment instructions',
    'ai.hateModePrompt': 'Hate mode instructions',
    'ai.finalPrompt': 'Final instructions',
    startMessage: 'Welcome message',
    'ai.contextRotationPercent': 25,
    'ai.historyRebuildEvents': 15,
    shellEnabled: false,
    javascriptEnabled: true,
} satisfies Record<(typeof adminOnlySettingKeys)[number], string | number | boolean>;

test.skipIf(!databaseUrl)(
    'settings resolution and signed config requests enforce authorization',
    async () => {
        if (!databaseUrl) throw new Error('SETTINGS_TEST_DATABASE_URL is required');
        const sql = postgres(databaseUrl, { max: 1 });
        const schema = `settings_test_${Date.now()}`;
        await sql.unsafe(`CREATE SCHEMA ${schema}`);
        const url = new URL(databaseUrl);
        url.searchParams.set('options', `-c search_path=${schema}`);
        const { db, close } = createDb(url.toString());
        try {
            await migrate(db, {
                migrationsFolder: `${import.meta.dir}/../db/migrations`,
                migrationsSchema: schema,
            });
            await sql.unsafe(
                `INSERT INTO ${schema}.chats (id, type, info) VALUES
                    (-1, 'supergroup', '{"title":"Group"}'), (-2, 'group', '{"title":"Secret"}'),
                    (-3, 'group', '{"title":"Archived"}'), (42, 'private', '{"first_name":"Test"}')`,
            );
            await sql.unsafe(
                `INSERT INTO ${schema}.chat_members (chat_id, user_id) VALUES (-1, 42), (-2, 42), (-1, 99)`,
            );

            await sql.unsafe(
                `INSERT INTO ${schema}.events (chat_id, topic_id, kind, payload, occurred_at) VALUES
                    (-1, 0, 'message', '{}', '2026-01-01T10:00:00Z'),
                    (-1, 7, 'message', '{}', '2026-01-01T11:00:00Z')`,
            );
            await sql.unsafe(
                `INSERT INTO ${schema}.conversations (chat_id, accounted_cost_usd)
                 VALUES (-1, NULL)`,
            );
            const budgets = createBudgets(db, {});
            const runs = createRuns(db);
            const usage = fauxAssistantMessage('').usage;
            const state = { models: { model: usage }, tools: {} };
            const key = { chatId: -1, topicId: 0 };
            usage.cost.total = 2;
            await runs.reconcile(key, state);
            usage.cost.total = 2.125;
            await runs.record(key, 42, 1, state);
            await runs.record(key, 42, 1, state);
            await budgets.recordStandalone(-1, 42, {
                ...usage,
                cost: { total: 0.0625 },
            });

            let audioModels = ['c'];
            const settings = createSettings(db, {
                audioModels: () => audioModels,
                models: ['a', 'b', 'c'],
                imageModels: ['a', 'c'],
                defaultModel: 'a',
                bundledSkills: await loadBundledSkills(),
            });
            await settings.set({ scope: 'global' }, 'b');
            await settings.set({ scope: 'chat', chatId: -1 }, 'c');
            expect(await settings.resolve(-1, 42)).toMatchObject({
                model: 'c',
                locale: 'ru',
                randomReplyProbability: 1,
                javascriptEnabled: false,
            });
            await settings.set({ scope: 'user', userId: 42 }, 'a');
            expect(await settings.resolve(-1, 42)).toMatchObject({ model: 'a' });
            await settings.reset({ scope: 'user', userId: 42 });
            await settings.setOption({ scope: 'global' }, 'locale', 'en');
            await settings.setOption({ scope: 'chat', chatId: -1 }, 'locale', 'uk');
            await settings.setOption({ scope: 'user', userId: 42 }, 'locale', 'pt');
            expect((await settings.resolve(-1, 42)).locale).toBe('pt');
            await settings.resetOption({ scope: 'user', userId: 42 }, 'locale');
            expect((await settings.resolve(-1, 42)).locale).toBe('uk');
            await settings.resetOption({ scope: 'chat', chatId: -1 }, 'locale');
            expect((await settings.resolve(-1, 42)).locale).toBe('en');

            expect((await settings.resolve(-1, 42))['ai.characterNamesModel']).toBe('a');
            await settings.setOption({ scope: 'global' }, 'ai.characterNamesModel', 'b');
            await settings.setOption({ scope: 'chat', chatId: -1 }, 'ai.characterNamesModel', 'c');
            await settings.setOption({ scope: 'user', userId: 42 }, 'ai.characterNamesModel', 'a');
            expect((await settings.resolve(-1, 42))['ai.characterNamesModel']).toBe('a');
            await settings.resetOption({ scope: 'user', userId: 42 }, 'ai.characterNamesModel');
            expect((await settings.resolve(-1, 42))['ai.characterNamesModel']).toBe('c');

            expect((await settings.resolve(-1, 42))['ai.stickerDescriptionModel']).toBe('a');
            expect(
                await settings
                    .setOption({ scope: 'global' }, 'ai.stickerDescriptionModel', 'b')
                    .then(
                        () => false,
                        () => true,
                    ),
            ).toBe(true);
            await settings.setOption({ scope: 'global' }, 'ai.stickerDescriptionModel', 'c');
            expect((await settings.resolve(-1, 42))['ai.stickerDescriptionModel']).toBe('c');
            await settings.resetOption({ scope: 'global' }, 'ai.stickerDescriptionModel');
            expect((await settings.resolve(-1, 42))['ai.stickerDescriptionModel']).toBe('a');

            let admin = true;
            let memberChecks = 0;
            const modelDisplay = {
                optionLabels: { a: 'a 🖼', b: 'b', c: 'c 🖼 🎬 — Trains on request data' },
                optionDescriptions: { a: '$1 / $4' },
            };
            const handler = createConfigHandler({
                db,
                settings,
                botToken: '123:secret',
                adminIds: [99],
                modelDisplay: () => modelDisplay,
                reasoningLevels: (modelId) =>
                    modelId === 'a' ? ['low', 'high'] : modelId === 'c' ? ['off', 'max'] : [],
                api: {
                    async getChatMember(chatId) {
                        memberChecks++;
                        if (chatId === -3) throw new Error('Chat not accessible to this bot');
                        if (chatId === -2) return { status: 'left' };
                        if (admin) return { status: 'administrator' };
                        return { status: 'member' };
                    },
                },
            });
            const auth = await sign(
                { user: { id: 42, first_name: 'Test' } },
                '123:secret',
                new Date(),
            );
            function request(
                method: string,
                path: string,
                body?: { scope: ConfigScope; chatId?: number; operations: ConfigOperation[] },
                authorization = auth,
            ) {
                return handler(
                    new Request(`https://example.test/api/config${path}`, {
                        method,
                        headers: { authorization: `tma ${authorization}` },
                        body: body && JSON.stringify(body),
                    }),
                );
            }
            const botAdminAuth = await sign(
                { user: { id: 99, first_name: 'Admin' } },
                '123:secret',
                new Date(),
            );
            const log = spyOn(console, 'log').mockImplementation(() => {});
            try {
                expect((await request('GET', '?scope=global&secret=private-value')).status).toBe(
                    403,
                );
                expect((await request('GET', '')).status).toBe(200);
                expect((await request('GET', '?scope=group&chatId=-2')).status).toBe(403);
                memberChecks = 0;
                const failingHandler = createConfigHandler({
                    db,
                    settings,
                    botToken: '123:secret',
                    adminIds: [99],
                    api: { getChatMember: async () => ({ status: 'member' }) },
                    refreshModels: async () => {
                        throw new Error('private-error');
                    },
                });
                const failed = await failingHandler(
                    new Request('https://example.test/api/config', {
                        headers: { authorization: `tma ${botAdminAuth}` },
                    }),
                );
                expect(failed.status).toBe(500);
                const entries = log.mock.calls.map(([marker, value]) => {
                    expect(marker).toBe('/api/config');
                    expect(value).not.toContain('private-value');
                    expect(value).not.toContain('private-error');
                    expect(value).not.toContain('chatId');
                    expect(value).not.toContain(botAdminAuth);
                    const entry = JSON.parse(String(value));
                    expect(entry.totalMs).toBeGreaterThanOrEqual(0);
                    return entry;
                });
                const database = expect.any(Number);
                expect(entries).toMatchObject([
                    { method: 'GET', scope: 'global', status: 403, phasesMs: { database } },
                    { method: 'GET', scope: 'launch', status: 200, phasesMs: { database } },
                    {
                        method: 'GET',
                        scope: 'group',
                        status: 403,
                        phasesMs: { database, telegram: expect.any(Number) },
                    },
                    {
                        method: 'GET',
                        scope: 'launch',
                        status: 500,
                        phasesMs: { models: expect.any(Number) },
                    },
                ]);
            } finally {
                log.mockRestore();
            }
            expect((await request('GET', '?scope=personal')).status).toBe(200);
            expect(memberChecks).toBe(0);
            const read = await request('GET', '?scope=group&chatId=-1');
            expect(memberChecks).toBe(1);
            const payload = configResponseSchema.parse(await read.json());
            expect(payload.chats.map((chat) => chat.id).sort((a, b) => a - b)).toEqual([
                -2, -1, 42,
            ]);
            expect(payload.chats.every((chat) => chat.usage === undefined)).toBe(true);
            admin = false;
            expect((await request('GET', '?scope=group&chatId=-1')).status).toBe(403);
            expect(payload.fields.some((field) => isAdminOnlySetting(field.key))).toBe(false);

            const rotationKey = 'ai.contextRotationPercent';
            async function readField(response: Response, key = rotationKey) {
                const { fields } = configResponseSchema.parse(await response.json());
                return fields.find((field) => field.key === key);
            }
            expect(
                await readField(await request('GET', '?scope=global', undefined, botAdminAuth)),
            ).toMatchObject({
                kind: 'range',
                value: 40,
                min: 1,
                max: 100,
                unit: '%',
                writable: true,
            });
            expect(
                await readField(await request('GET', '', undefined, botAdminAuth)),
            ).toBeUndefined();
            function saveGlobal(operation: ConfigOperation) {
                return request(
                    'PUT',
                    '',
                    { scope: 'global', operations: [operation] },
                    botAdminAuth,
                );
            }
            for (const value of [0, 40.5, 101]) {
                expect((await saveGlobal({ key: rotationKey, value })).status).toBe(400);
            }
            expect(
                await readField(await saveGlobal({ key: rotationKey, value: 25 })),
            ).toMatchObject({
                value: 25,
                overridden: true,
            });
            expect((await settings.resolve(-1, 42))[rotationKey]).toBe(25);
            expect(
                await readField(await saveGlobal({ key: rotationKey, reset: true })),
            ).toMatchObject({ value: 40, overridden: false });

            const historyKey = 'ai.historyRebuildEvents';
            for (const value of [-1, 20.5, 201]) {
                expect((await saveGlobal({ key: historyKey, value })).status).toBe(400);
            }
            expect((await settings.resolve(-1, 42))[historyKey]).toBe(40);
            expect(
                await readField(await saveGlobal({ key: historyKey, value: 0 }), historyKey),
            ).toMatchObject({ kind: 'number', value: 0, overridden: true });
            expect((await settings.resolve(-1, 42))[historyKey]).toBe(0);
            expect(
                await readField(await saveGlobal({ key: historyKey, reset: true }), historyKey),
            ).toMatchObject({ value: 40, overridden: false });

            const instructionsKey = 'ai.businessInstructions';
            const instructions = 'Ask unknown senders to explain why they are reaching out.';
            async function personalInstructions(response: Response) {
                const { fields } = configResponseSchema.parse(await response.json());
                return fields.find((field) => field.key === instructionsKey);
            }
            expect(await personalInstructions(await request('GET', ''))).toMatchObject({
                kind: 'text',
                multiline: true,
                optional: true,
                value: '',
                writable: true,
            });
            function saveInstructions(value: string) {
                return request('PUT', '', {
                    scope: 'personal',
                    operations: [{ key: instructionsKey, value }],
                });
            }
            expect((await saveInstructions('x'.repeat(4001))).status).toBe(400);
            expect(await personalInstructions(await saveInstructions(instructions))).toMatchObject({
                value: instructions,
                overridden: true,
            });
            expect(await personalInstructions(await request('GET', ''))).toMatchObject({
                value: instructions,
            });
            expect(
                await personalInstructions(await request('GET', '?scope=private')),
            ).toBeUndefined();
            expect(
                await personalInstructions(await request('GET', '', undefined, botAdminAuth)),
            ).toMatchObject({ value: '' });
            expect(
                (
                    await request('PUT', '', {
                        scope: 'private',
                        operations: [{ key: instructionsKey, value: 'not personal' }],
                    })
                ).status,
            ).toBe(403);
            expect(
                (
                    await request(
                        'PUT',
                        '',
                        {
                            scope: 'global',
                            operations: [{ key: instructionsKey, value: 'not personal' }],
                        },
                        botAdminAuth,
                    )
                ).status,
            ).toBe(403);
            expect(
                await personalInstructions(
                    await request('PUT', '', {
                        scope: 'personal',
                        operations: [{ key: instructionsKey, reset: true }],
                    }),
                ),
            ).toMatchObject({ value: '', overridden: false });

            const delayKey = 'ai.businessReplyDelaySeconds';
            function saveDelay(operation: ConfigOperation) {
                return request('PUT', '', { scope: 'personal', operations: [operation] });
            }
            expect(await readField(await request('GET', ''), delayKey)).toMatchObject({
                kind: 'range',
                value: 40,
                inheritedValue: 40,
                overridden: false,
                min: 0,
                max: 600,
                step: 1,
                unit: ' s',
                writable: true,
            });
            expect(payload.fields.some((field) => field.key === delayKey)).toBe(false);
            expect(
                await readField(await request('GET', '?scope=private'), delayKey),
            ).toBeUndefined();
            expect(
                await readField(
                    await request('GET', '?scope=global', undefined, botAdminAuth),
                    delayKey,
                ),
            ).toBeUndefined();
            expect((await saveGlobal({ key: delayKey, value: 60 })).status).toBe(403);
            for (const value of [-1, 40.5, 601, '40']) {
                expect((await saveDelay({ key: delayKey, value })).status).toBe(400);
            }
            for (const value of [600, 0]) {
                expect(
                    await readField(await saveDelay({ key: delayKey, value }), delayKey),
                ).toMatchObject({ value, overridden: true });
            }
            expect((await settings.resolve(-1, 42))[delayKey]).toBe(0);
            expect((await settings.resolve(-1, 99))[delayKey]).toBe(40);
            expect(
                await readField(await saveDelay({ key: delayKey, reset: true }), delayKey),
            ).toMatchObject({ value: 40, overridden: false });

            const directory = configResponseSchema.parse(
                await (await request('GET', '', undefined, botAdminAuth)).json(),
            ).chats;
            expect(directory).toEqual(
                expect.arrayContaining([
                    {
                        id: -1,
                        title: 'Group',
                        type: 'group',
                        membership: 'member',
                        usage: { costUsd: 0.1875, lastActiveAt: '2026-01-01T11:00:00.000Z' },
                    },
                    {
                        id: -2,
                        title: 'Secret',
                        type: 'group',
                        membership: 'unverified',
                        usage: { costUsd: null, lastActiveAt: null },
                    },
                    {
                        id: 42,
                        title: 'Test',
                        type: 'private',
                        membership: 'not-member',
                        usage: { costUsd: null, lastActiveAt: null },
                    },
                    {
                        id: 99,
                        title: 'Private chat',
                        type: 'private',
                        membership: 'member',
                        usage: { costUsd: null, lastActiveAt: null },
                    },
                ]),
            );
            const checksBeforeAdminChanges = memberChecks;
            for (const chatId of [-1, -2, -3]) {
                const group = await request(
                    'GET',
                    `?scope=group&chatId=${chatId}`,
                    undefined,
                    botAdminAuth,
                );
                expect(group.status).toBe(200);
                expect(await readField(group, 'locale')).toMatchObject({ writable: true });
                const saved = await request(
                    'PUT',
                    '',
                    { scope: 'group', chatId, operations: [{ key: 'locale', value: 'hi' }] },
                    botAdminAuth,
                );
                expect(saved.status).toBe(200);
                expect(await readField(saved, 'locale')).toMatchObject({
                    value: 'hi',
                    overridden: true,
                });
                expect((await settings.read({ scope: 'chat', chatId }, 'locale')).value).toBe('hi');
            }
            expect(memberChecks).toBe(checksBeforeAdminChanges);
            const privateRead = await request(
                'GET',
                '?scope=private&chatId=42',
                undefined,
                botAdminAuth,
            );
            expect(privateRead.status).toBe(200);
            expect(
                configResponseSchema
                    .parse(await privateRead.json())
                    .fields.every((field) => !field.writable),
            ).toBe(true);
            expect(
                (
                    await request(
                        'PUT',
                        '',
                        {
                            scope: 'private',
                            chatId: 42,
                            operations: [{ key: 'locale', value: 'hi' }],
                        },
                        botAdminAuth,
                    )
                ).status,
            ).toBe(403);
            expect(
                (await request('GET', '?scope=group&chatId=-10', undefined, botAdminAuth)).status,
            ).toBe(403);
            expect(
                (
                    await request(
                        'PUT',
                        '',
                        {
                            scope: 'group',
                            chatId: -10,
                            operations: [{ key: 'locale', value: 'hi' }],
                        },
                        botAdminAuth,
                    )
                ).status,
            ).toBe(403);
            expect((await request('GET', '?scope=private&chatId=99')).status).toBe(403);
            expect((await request('GET', '?scope=group&chatId=-2')).status).toBe(403);
            expect((await request('GET', '?scope=group&chatId=-3')).status).toBe(403);
            expect(
                (
                    await request('PUT', '', {
                        scope: 'group',
                        chatId: -1,
                        operations: [{ key: 'locale', value: 'en' }],
                    })
                ).status,
            ).toBe(403);
            expect((await request('GET', '?scope=global')).status).toBe(403);
            expect(
                (
                    await request('PUT', '', {
                        scope: 'group',
                        chatId: -1,
                        operations: [{ key: 'ai.model', value: 'a' }],
                    })
                ).status,
            ).toBe(403);
            for (const scope of ['personal', 'private'] as const) {
                const response = configResponseSchema.parse(
                    await (await request('GET', `?scope=${scope}`)).json(),
                );
                expect(response.fields.some((field) => isAdminOnlySetting(field.key))).toBe(false);
                for (const key of adminOnlySettingKeys) {
                    const value = adminOnlyTestValues[key];
                    expect(
                        (
                            await request('PUT', '', {
                                scope,
                                operations: [
                                    { key: 'locale', value: 'hi' },
                                    { key, value },
                                ],
                            })
                        ).status,
                    ).toBe(403);
                    expect(
                        (await request('PUT', '', { scope, operations: [{ key, reset: true }] }))
                            .status,
                    ).toBe(403);
                }
            }
            expect((await settings.resolve(42, 42)).locale).toBe('en');
            expect(
                (
                    await request('PUT', '', {
                        scope: 'group',
                        chatId: -1,
                        operations: [{ key: 'ai.prompt', value: 'forbidden' }],
                    })
                ).status,
            ).toBe(403);
            const reasoning = await request(
                'PUT',
                '',
                {
                    scope: 'personal',
                    operations: [
                        { key: 'ai.model', value: 'a' },
                        { key: 'ai.reasoningLevel', value: 'high' },
                        { key: 'ai.characterNamesModel', value: 'c' },
                        { key: 'ai.characterNamesReasoningLevel', value: 'max' },
                    ],
                },
                botAdminAuth,
            );
            expect(reasoning.status).toBe(200);
            const reasoningFields = configResponseSchema.parse(await reasoning.json()).fields;
            for (const key of modelKeys) {
                const field = reasoningFields.find((item) => item.key === key);
                if (key === 'ai.transcriptionModel') {
                    expect(field).toMatchObject({
                        writable: true,
                        value: 'mimo-v2.6-flash',
                        options: ['c'],
                        optionLabels: { c: modelDisplay.optionLabels.c },
                    });
                } else if (key === 'ai.stickerDescriptionModel') {
                    expect(field).toMatchObject({
                        writable: true,
                        options: ['a', 'c'],
                        optionLabels: {
                            a: 'a 🖼',
                            c: 'c 🖼 🎬 — Trains on request data',
                        },
                        optionDescriptions: { a: '$1 / $4' },
                    });
                } else {
                    expect(field).toMatchObject({
                        writable: true,
                        options: ['a', 'b', 'c'],
                        ...modelDisplay,
                    });
                }
            }
            expect(
                (
                    await request(
                        'PUT',
                        '',
                        {
                            scope: 'global',
                            operations: [{ key: 'ai.stickerDescriptionModel', value: 'b' }],
                        },
                        botAdminAuth,
                    )
                ).status,
            ).toBe(400);
            expect(
                (
                    await request(
                        'PUT',
                        '',
                        {
                            scope: 'global',
                            operations: [{ key: 'ai.stickerDescriptionModel', value: 'c' }],
                        },
                        botAdminAuth,
                    )
                ).status,
            ).toBe(200);
            expect((await settings.resolve(-1, 99))['ai.stickerDescriptionModel']).toBe('c');
            function setTranscriptionModel(value: string) {
                return request(
                    'PUT',
                    '',
                    {
                        scope: 'global',
                        operations: [{ key: 'ai.transcriptionModel', value }],
                    },
                    botAdminAuth,
                );
            }
            expect((await setTranscriptionModel('b')).status).toBe(400);
            audioModels = ['b'];
            expect((await setTranscriptionModel('b')).status).toBe(200);
            expect((await settings.resolve(-1, 99))['ai.transcriptionModel']).toBe('b');
            audioModels = ['c'];
            expect(settings.audioModels).toEqual(['c']);
            expect((await settings.read({ scope: 'global' }, 'ai.transcriptionModel')).value).toBe(
                'mimo-v2.6-flash',
            );
            expect(
                reasoningFields.find((field) => field.key === 'ai.reasoningLevel'),
            ).toMatchObject({
                value: 'high',
                options: ['default', 'low', 'high'],
                optionsByModel: {
                    a: ['default', 'low', 'high'],
                    b: [],
                    c: ['default', 'off', 'max'],
                },
            });
            expect(
                reasoningFields.find((field) => field.key === 'ai.characterNamesReasoningLevel'),
            ).toMatchObject({
                value: 'max',
                options: ['default', 'off', 'max'],
            });
            expect(await settings.resolve(-1, 99)).toMatchObject({
                'ai.reasoningLevel': 'high',
                'ai.characterNamesReasoningLevel': 'max',
            });
            const js = [{ key: 'javascriptEnabled', value: true }];
            expect(
                await readField(
                    await request('GET', '?scope=private', undefined, botAdminAuth),
                    'javascriptEnabled',
                ),
            ).toMatchObject({
                kind: 'boolean',
                value: false,
                inheritedValue: false,
                writable: true,
            });
            expect(
                await readField(
                    await request('GET', '?scope=personal', undefined, botAdminAuth),
                    'javascriptEnabled',
                ),
            ).toBeUndefined();
            expect(
                (await request('PUT', '', { scope: 'private', operations: js }, botAdminAuth))
                    .status,
            ).toBe(200);
            expect((await settings.resolve(99, 99)).javascriptEnabled).toBe(true);
            expect((await settings.resolve(42, 42)).javascriptEnabled).toBe(false);
            expect(
                (await request('PUT', '', { scope: 'global', operations: js }, botAdminAuth))
                    .status,
            ).toBe(200);
            expect((await settings.resolve(-1, 42)).javascriptEnabled).toBe(true);
            expect(
                await settings
                    .setOption({ scope: 'user', userId: 42 }, 'javascriptEnabled', true)
                    .then(
                        () => false,
                        () => true,
                    ),
            ).toBe(true);
            admin = true;
            for (const key of adminOnlySettingKeys) {
                const value = adminOnlyTestValues[key];
                for (const operation of [
                    { key, value },
                    { key, reset: true as const },
                ]) {
                    expect(
                        (
                            await request('PUT', '', {
                                scope: 'group',
                                chatId: -1,
                                operations: [operation],
                            })
                        ).status,
                    ).toBe(403);
                }
            }
            function saveGroupJavaScript(operation: ConfigOperation) {
                return request(
                    'PUT',
                    '',
                    { scope: 'group', chatId: -1, operations: [operation] },
                    botAdminAuth,
                );
            }
            expect(
                await readField(
                    await saveGroupJavaScript({ key: 'javascriptEnabled', value: false }),
                    'javascriptEnabled',
                ),
            ).toMatchObject({ value: false, inheritedValue: true, writable: true });
            expect((await settings.resolve(-1, 42)).javascriptEnabled).toBe(false);
            expect(
                (await saveGroupJavaScript({ key: 'javascriptEnabled', value: 'true' })).status,
            ).toBe(400);
            expect(
                (await saveGroupJavaScript({ key: 'javascriptEnabled', reset: true })).status,
            ).toBe(200);
            expect((await settings.resolve(-1, 42)).javascriptEnabled).toBe(true);
            function saveGroupPrompts(operations: ConfigOperation[]) {
                return request('PUT', '', { scope: 'group', chatId: -1, operations }, botAdminAuth);
            }
            const savedPrompts = await saveGroupPrompts(
                promptKeys.map((key) => ({ key, value: `custom ${key}` })),
            );
            expect(savedPrompts.status).toBe(200);
            const promptResponse = configResponseSchema.parse(await savedPrompts.json());
            for (const key of promptKeys)
                expect(promptResponse.fields.find((field) => field.key === key)).toMatchObject({
                    kind: 'text',
                    multiline: true,
                    value: `custom ${key}`,
                    overridden: true,
                    writable: true,
                });
            const groupRead = await request('GET', '?scope=group&chatId=-1');
            expect(groupRead.status).toBe(200);
            const { fields } = configResponseSchema.parse(await groupRead.json());
            expect(fields.some((field) => isAdminOnlySetting(field.key))).toBe(false);

            expect(
                (
                    await saveGroupPrompts([
                        { key: 'ai.prompt', value: 'not saved' },
                        { key: 'startMessage', value: 123 },
                    ])
                ).status,
            ).toBe(400);
            expect((await settings.resolve(-1, 42))['ai.prompt']).toBe('custom ai.prompt');
            const resetPrompts = await saveGroupPrompts(
                promptKeys.map((key) => ({ key, reset: true })),
            );
            expect(resetPrompts.status).toBe(200);
            expect((await settings.resolve(-1, 42))['ai.prompt']).not.toBe('custom ai.prompt');
            expect(
                (
                    await request(
                        'PUT',
                        '',
                        {
                            scope: 'group',
                            chatId: -1,
                            operations: [{ key: 'ai.characterNamesModel', value: 'invalid' }],
                        },
                        botAdminAuth,
                    )
                ).status,
            ).toBe(400);
            expect(
                (
                    await request(
                        'PUT',
                        '',
                        {
                            scope: 'group',
                            chatId: -1,
                            operations: [{ key: 'ai.characterNamesModel', reset: true }],
                        },
                        botAdminAuth,
                    )
                ).status,
            ).toBe(200);
            expect((await settings.resolve(-1, 42))['ai.characterNamesModel']).toBe('b');
            expect(
                (
                    await request(
                        'PUT',
                        '',
                        {
                            scope: 'group',
                            chatId: -1,
                            operations: [
                                { key: 'ai.model', value: 'a' },
                                { key: 'unknown', reset: true },
                            ],
                        },
                        botAdminAuth,
                    )
                ).status,
            ).toBe(400);
            expect((await settings.resolve(-1, 42)).model).toBe('c');
            expect(
                (
                    await request(
                        'PUT',
                        '',
                        {
                            scope: 'group',
                            chatId: -1,
                            operations: [{ key: 'ai.model', value: 'a' }],
                        },
                        botAdminAuth,
                    )
                ).status,
            ).toBe(200);
            expect((await settings.resolve(-1, 42)).model).toBe('a');

            const shell = await request(
                'PUT',
                '',
                {
                    scope: 'group',
                    chatId: -1,
                    operations: [{ key: 'shellEnabled', value: false }],
                },
                botAdminAuth,
            );
            expect(shell.status).toBe(200);
            const shellFields = configResponseSchema.parse(await shell.json()).fields;
            expect(shellFields.find((field) => field.key === 'shellEnabled')).toMatchObject({
                kind: 'boolean',
                value: false,
                writable: true,
            });

            const chatConfig = await request('PUT', '', {
                scope: 'group',
                chatId: -1,
                operations: [
                    { key: 'locale', value: 'uk' },
                    { key: 'hateMode', value: true },
                    { key: 'randomReplyProbability', value: 0.5 },
                    { key: 'tendToReplyProbability', value: 75 },
                    { key: 'tendToIgnoreProbability', value: 40 },
                    { key: 'names', value: ['Slusha', 'Bot'] },
                    { key: 'tendToReply', value: ['hello'] },
                ],
            });
            expect(chatConfig.status).toBe(200);
            const chatFields = configResponseSchema.parse(await chatConfig.json()).fields;
            expect(
                chatFields.find((field) => field.key === 'randomReplyProbability'),
            ).toMatchObject({
                kind: 'range',
                min: 0,
                max: 5,
                step: 0.1,
                value: 0.5,
            });

            const aboveCap = await request('PUT', '', {
                scope: 'group',
                chatId: -1,
                operations: [{ key: 'randomReplyProbability', value: 5.1 }],
            });
            expect(aboveCap.status).toBe(400);
            expect(await settings.resolve(-1, 42)).toMatchObject({
                locale: 'uk',
                hateMode: true,
                shellEnabled: false,
                randomReplyProbability: 0.5,
                tendToReplyProbability: 75,
                tendToIgnoreProbability: 40,
                names: ['Slusha', 'Bot'],
                tendToReply: ['hello'],
            });
            expect(
                (
                    await request('PUT', '', {
                        scope: 'personal',
                        operations: [{ key: 'names', value: ['custom'] }],
                    })
                ).status,
            ).toBe(403);

            const checksBefore = memberChecks;
            expect((await request('GET', '?scope=group&chatId=-1')).status).toBe(200);
            expect(memberChecks).toBe(checksBefore + 1);

            // Stale/removed model IDs in DB fall back cleanly instead of crashing resolve or config loads.
            await sql.unsafe(
                `INSERT INTO ${schema}.settings (scope, scope_id, key, value) VALUES ('user', '42', 'ai.model', '"removed-legacy-model"') ON CONFLICT (scope, scope_id, key) DO UPDATE SET value = EXCLUDED.value`,
            );
            expect((await settings.resolve(-1, 42)).model).toBe('a');
            expect((await request('GET', '?scope=personal')).status).toBe(200);

            const skillName = 'about-slusha';
            const descriptionKey = skillSettingKey(skillName, 'description');
            const bodyKey = skillSettingKey(skillName, 'body');
            async function globalConfig(operations?: ConfigOperation[]) {
                const response = operations
                    ? await request('PUT', '', { scope: 'global', operations }, botAdminAuth)
                    : await request('GET', '?scope=global', undefined, botAdminAuth);
                expect(response.status).toBe(200);
                return configResponseSchema.parse(await response.json()).fields;
            }
            const defaults = await globalConfig();
            const description = defaults.find((field) => field.key === descriptionKey);
            expect(description).toMatchObject({
                kind: 'text',
                overridden: false,
                multiline: false,
            });
            expect(defaults.find((field) => field.key === bodyKey)).toMatchObject({
                kind: 'text',
                overridden: false,
                multiline: true,
                value: expect.stringContaining('@slushaquotes'),
            });
            expect(
                configResponseSchema
                    .parse(
                        await (
                            await request('GET', '?scope=personal', undefined, botAdminAuth)
                        ).json(),
                    )
                    .fields.some((field) => field.key === bodyKey),
            ).toBe(false);
            const skillOperations = [
                { key: descriptionKey, value: 'A new routing description.' },
                { key: bodyKey, value: 'Updated Markdown from the settings mini-app.' },
            ];
            expect(
                (await request('PUT', '', { scope: 'global', operations: skillOperations })).status,
            ).toBe(403);
            expect(
                (
                    await request(
                        'PUT',
                        '',
                        { scope: 'personal', operations: skillOperations },
                        botAdminAuth,
                    )
                ).status,
            ).toBe(403);
            const invalid = await request(
                'PUT',
                '',
                {
                    scope: 'global',
                    operations: [{ key: bodyKey, value: '  ' }],
                },
                botAdminAuth,
            );
            expect(invalid.status).toBe(400);
            expect(await invalid.json()).toMatchObject({
                fieldErrors: { [bodyKey]: expect.any(String) },
            });
            expect(
                (
                    await request(
                        'PUT',
                        '',
                        {
                            scope: 'global',
                            operations: [
                                { key: 'skills.unbundled.body', value: 'Cannot add new skills.' },
                            ],
                        },
                        botAdminAuth,
                    )
                ).status,
            ).toBe(400);

            const faux = fauxProvider({ provider: 'opencode-go', models: [{ id: 'a' }] });
            const models = createModels();
            models.setProvider(faux.provider);
            const sessions = await createAgentSessions({
                storage: new MemoryStorage(),
                models,
                skills: settings.skills,
                actions: {
                    async reply() {},
                    async react() {},
                    async shell() {
                        return '';
                    },
                },
            });
            async function checkSkill(
                eventId: number,
                expectedDescription: string,
                expectedBody: string,
            ) {
                faux.setResponses([
                    ({ messages }) => {
                        const prompt = getCurrentSystemPrompt(messages);
                        expect(prompt).toContain(`${skillName}: ${expectedDescription}`);
                        expect(prompt).not.toContain(expectedBody);
                        return fauxAssistantMessage(
                            [
                                fauxToolCall('codemode', {
                                    code: `return await tools.load_skill({ name: '${skillName}' })`,
                                }),
                            ],
                            { stopReason: 'toolUse' },
                        );
                    },
                    ({ messages }) => {
                        const result = messages.at(-1);
                        if (result?.role !== 'toolResult') throw new Error('Missing skill result');
                        expect(result.isError).toBe(false);
                        expect(JSON.stringify(result.content)).toContain(expectedBody);
                        return fauxAssistantMessage([]);
                    },
                ]);
                const { settlement } = await sessions.run(
                    { chatId: 42, topicId: 0 },
                    {
                        eventId,
                        generation: 0,
                        requestId: `editable-skill-${eventId}`,
                        model: 'a',
                        text: 'что ты умеешь?',
                    },
                );
                expect(settlement.status).toBe('done');
            }
            try {
                const defaultDescription = String(description?.value);
                await checkSkill(1, defaultDescription, '@slushaquotes');
                const saved = await globalConfig(skillOperations);
                for (const { key, value } of skillOperations) {
                    expect(saved.find((field) => field.key === key)).toMatchObject({
                        value,
                        overridden: true,
                    });
                }
                await checkSkill(2, skillOperations[0].value, skillOperations[1].value);
                const reset = await globalConfig(
                    skillOperations.map(({ key }) => ({ key, reset: true })),
                );
                for (const { key } of skillOperations) {
                    expect(reset.find((field) => field.key === key)).toEqual(
                        defaults.find((field) => field.key === key),
                    );
                }
                await checkSkill(3, defaultDescription, '@slushaquotes');
            } finally {
                await sessions.close();
            }

            // Global-only chat whitelist is editable in global scope by admins and rejected elsewhere.
            const globalAdminAuth = await sign(
                { user: { id: 99, first_name: 'Admin' } },
                '123:secret',
                new Date(),
            );
            expect(await settings.isChatAllowed(-1)).toBe(true);
            expect(
                (
                    await request('PUT', '', {
                        scope: 'group',
                        chatId: -1,
                        operations: [{ key: 'allowedChatIds', value: ['-1'] }],
                    })
                ).status,
            ).toBe(403);
            expect(
                (
                    await request(
                        'PUT',
                        '',
                        {
                            scope: 'global',
                            operations: [{ key: 'allowedChatIds', value: ['-1'] }],
                        },
                        globalAdminAuth,
                    )
                ).status,
            ).toBe(200);
            await settings.setOption({ scope: 'global' }, 'whitelistEnabled', false);
            expect(await settings.isChatAllowed(-2)).toBe(true);
            await settings.setOption({ scope: 'global' }, 'whitelistEnabled', true);
            expect(await settings.isChatAllowed(-1)).toBe(true);
            expect(await settings.isChatAllowed(-2)).toBe(false);
            const globalResponse = configResponseSchema.parse(
                await (await request('GET', '?scope=global', undefined, globalAdminAuth)).json(),
            );
            expect(
                globalResponse.fields.find((field) => field.key === 'allowedChatIds'),
            ).toMatchObject({
                kind: 'string-list',
                value: ['-1'],
                overridden: true,
                writable: true,
            });
            expect(
                (
                    await request(
                        'PUT',
                        '',
                        {
                            scope: 'global',
                            operations: [{ key: 'allowedChatIds', reset: true }],
                        },
                        globalAdminAuth,
                    )
                ).status,
            ).toBe(200);
            expect(await settings.isChatAllowed(-2)).toBe(false);

            const expired = await sign(
                { user: { id: 42, first_name: 'Test' } },
                '123:secret',
                new Date(Date.now() - 90000000),
            );
            expect(
                (
                    await handler(
                        new Request('https://example.test/api/config', {
                            headers: { authorization: `tma ${expired}` },
                        }),
                    )
                ).status,
            ).toBe(401);
        } finally {
            await close();
            await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
            await sql.end();
        }
    },
);
