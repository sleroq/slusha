import { test, expect } from 'bun:test';
import { sign } from '@tma.js/init-data-node/web';
import postgres from 'postgres';
import {
    adminOnlySettingKeys,
    configResponseSchema,
    isAdminOnlySetting,
    modelKeys,
    type ConfigOperation,
    type ConfigScope,
} from '../../shared/config-contract';
import { createDb } from '../db/client';
import { createConfigHandler, createSettings } from './index';

const databaseUrl = process.env.SETTINGS_TEST_DATABASE_URL;
const adminOnlyTestValues = {
    'ai.model': 'c',
    'ai.characterNamesModel': 'c',
    'ai.reasoningLevel': 'high',
    'ai.characterNamesReasoningLevel': 'max',
    shellEnabled: false,
} satisfies Record<(typeof adminOnlySettingKeys)[number], string | boolean>;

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
            await sql.unsafe(
                `CREATE TABLE ${schema}.settings (scope text NOT NULL, scope_id text NOT NULL, key text NOT NULL, value jsonb NOT NULL, PRIMARY KEY (scope, scope_id, key))`,
            );
            await sql.unsafe(
                `CREATE TABLE ${schema}.chats (id bigint PRIMARY KEY, type text NOT NULL, info jsonb NOT NULL)`,
            );
            await sql.unsafe(
                `CREATE TABLE ${schema}.chat_members (chat_id bigint NOT NULL, user_id bigint NOT NULL, last_seen timestamptz, PRIMARY KEY (chat_id, user_id))`,
            );
            await sql.unsafe(
                `INSERT INTO ${schema}.chats VALUES
                    (-1, 'supergroup', '{"title":"Group"}'), (-2, 'group', '{"title":"Secret"}'),
                    (-3, 'group', '{"title":"Archived"}'), (42, 'private', '{"first_name":"Test"}')`,
            );
            await sql.unsafe(
                `INSERT INTO ${schema}.chat_members (chat_id, user_id) VALUES (-1, 42), (-2, 42), (-1, 99)`,
            );

            const settings = createSettings(db, { models: ['a', 'b', 'c'], defaultModel: 'a' });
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

            let admin = false;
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
            const read = await request('GET', '?scope=group&chatId=-1');
            const payload = configResponseSchema.parse(await read.json());
            expect(payload.chats.map((chat) => chat.id).sort((a, b) => a - b)).toEqual([-1, 42]);
            expect(payload.fields.some((field) => isAdminOnlySetting(field.key))).toBe(false);

            const directory = configResponseSchema.parse(
                await (await request('GET', '', undefined, botAdminAuth)).json(),
            ).chats;
            expect(directory).toEqual(
                expect.arrayContaining([
                    { id: -1, title: 'Group', type: 'group', membership: 'member' },
                    { id: -2, title: 'Secret', type: 'group', membership: 'not-member' },
                    { id: -3, title: 'Archived', type: 'group', membership: 'unverified' },
                    { id: 42, title: 'Test', type: 'private', membership: 'not-member' },
                    { id: 99, title: 'Private chat', type: 'private', membership: 'member' },
                ]),
            );
            for (const [scope, chatId] of [
                ['group', -2],
                ['group', -3],
                ['private', 42],
            ] as const) {
                const path = `?scope=${scope}&chatId=${chatId}`;
                const response = await request('GET', path, undefined, botAdminAuth);
                expect(response.status).toBe(200);
                const fields = configResponseSchema.parse(await response.json()).fields;
                expect(fields.length).toBeGreaterThan(0);
                expect(fields.every((field) => !field.writable)).toBe(true);
                const update = await request(
                    'PUT',
                    '',
                    { scope, chatId, operations: [{ key: 'locale', value: 'hi' }] },
                    botAdminAuth,
                );
                expect(update.status).toBe(403);
            }
            expect(
                (await request('GET', '?scope=group&chatId=-10', undefined, botAdminAuth)).status,
            ).toBe(403);
            expect((await request('GET', '?scope=private&chatId=99')).status).toBe(403);
            expect((await request('GET', '?scope=group&chatId=-2')).status).toBe(403);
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
                expect(reasoningFields.find((field) => field.key === key)).toMatchObject({
                    writable: true,
                    ...modelDisplay,
                });
            }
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
            expect(payload.fields.find((field) => field.key === 'javascriptEnabled')).toMatchObject(
                {
                    kind: 'boolean',
                    value: false,
                    inheritedValue: false,
                    writable: false,
                },
            );
            expect(
                (await request('PUT', '', { scope: 'group', chatId: -1, operations: js })).status,
            ).toBe(403);
            expect((await request('PUT', '', { scope: 'personal', operations: js })).status).toBe(
                403,
            );
            expect((await request('PUT', '', { scope: 'global', operations: js })).status).toBe(
                403,
            );
            expect(
                (await request('PUT', '', { scope: 'private', chatId: 99, operations: js })).status,
            ).toBe(403);
            expect((await request('PUT', '', { scope: 'private', operations: js })).status).toBe(
                200,
            );
            expect((await settings.resolve(42, 42)).javascriptEnabled).toBe(true);
            expect((await settings.resolve(-1, 42)).javascriptEnabled).toBe(false);
            expect(
                (await request('PUT', '', { scope: 'global', operations: js }, botAdminAuth))
                    .status,
            ).toBe(200);
            expect((await settings.resolve(-1, 42)).javascriptEnabled).toBe(true);
            expect(
                (
                    await request(
                        'PUT',
                        '',
                        { scope: 'group', chatId: -1, operations: js },
                        botAdminAuth,
                    )
                ).status,
            ).toBe(403);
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
            expect(
                (
                    await request('PUT', '', {
                        scope: 'group',
                        chatId: -1,
                        operations: [{ key: 'javascriptEnabled', value: false }],
                    })
                ).status,
            ).toBe(200);
            expect((await settings.resolve(-1, 42)).javascriptEnabled).toBe(false);
            expect(
                (
                    await request('PUT', '', {
                        scope: 'group',
                        chatId: -1,
                        operations: [{ key: 'javascriptEnabled', value: 'true' }],
                    })
                ).status,
            ).toBe(400);
            expect(
                (
                    await request('PUT', '', {
                        scope: 'group',
                        chatId: -1,
                        operations: [{ key: 'javascriptEnabled', reset: true }],
                    })
                ).status,
            ).toBe(200);
            expect((await settings.resolve(-1, 42)).javascriptEnabled).toBe(true);
            const promptKeys = [
                'ai.prompt',
                'ai.prePrompt',
                'ai.privateChatPromptAddition',
                'ai.groupChatPromptAddition',
                'ai.commentsPromptAddition',
                'ai.hateModePrompt',
                'ai.finalPrompt',
                'ai.chatActionsToolDescription',
                'startMessage',
            ];
            expect(
                (
                    await request('PUT', '', {
                        scope: 'group',
                        chatId: -1,
                        operations: promptKeys.map((key) => ({ key, value: `custom ${key}` })),
                    })
                ).status,
            ).toBe(200);
            const promptResponse = configResponseSchema.parse(
                await (await request('GET', '?scope=group&chatId=-1')).json(),
            );
            for (const key of promptKeys)
                expect(promptResponse.fields.find((field) => field.key === key)).toMatchObject({
                    kind: 'text',
                    multiline: true,
                    value: `custom ${key}`,
                    overridden: true,
                });
            expect(
                (
                    await request('PUT', '', {
                        scope: 'group',
                        chatId: -1,
                        operations: [
                            { key: 'ai.prompt', value: 'not saved' },
                            { key: 'startMessage', value: 123 },
                        ],
                    })
                ).status,
            ).toBe(400);
            expect((await settings.resolve(-1, 42))['ai.prompt']).toBe('custom ai.prompt');
            expect(
                (
                    await request('PUT', '', {
                        scope: 'group',
                        chatId: -1,
                        operations: promptKeys.map((key) => ({ key, reset: true as const })),
                    })
                ).status,
            ).toBe(200);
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

            expect(
                (
                    await request('PUT', '', {
                        scope: 'group',
                        chatId: -1,
                        operations: [
                            { key: 'locale', value: 'uk' },
                            { key: 'hateMode', value: true },
                            { key: 'randomReplyProbability', value: 15 },
                            { key: 'tendToReplyProbability', value: 75 },
                            { key: 'tendToIgnoreProbability', value: 40 },
                            { key: 'names', value: ['Slusha', 'Bot'] },
                            { key: 'tendToReply', value: ['hello'] },
                        ],
                    })
                ).status,
            ).toBe(200);
            expect(await settings.resolve(-1, 42)).toMatchObject({
                locale: 'uk',
                hateMode: true,
                shellEnabled: false,
                randomReplyProbability: 15,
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
            expect(memberChecks).toBe(checksBefore);

            // Stale/removed model IDs in DB fall back cleanly instead of crashing resolve or config loads.
            await sql.unsafe(
                `INSERT INTO ${schema}.settings (scope, scope_id, key, value) VALUES ('user', '42', 'ai.model', '"removed-legacy-model"') ON CONFLICT (scope, scope_id, key) DO UPDATE SET value = EXCLUDED.value`,
            );
            expect((await settings.resolve(-1, 42)).model).toBe('a');
            expect((await request('GET', '?scope=personal')).status).toBe(200);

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
            expect(await settings.isChatAllowed(-2)).toBe(true);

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
