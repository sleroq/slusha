import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { characterInstructions, createCharacters } from '../characters';
import { createSettings } from '../settings';
import { createDb } from './client';
import { importLegacy } from './import-legacy';
import {
    chats,
    chatMembers,
    conversations,
    events,
    optOuts,
    settings,
    summaries,
    updates,
    usage,
    users,
} from './schema';

const databaseUrl = process.env.TEST_DATABASE_URL;

test.skipIf(!databaseUrl)(
    'imports legacy users, summaries, opt-outs, and scoped prompts without restoring history or unrelated settings',
    async () => {
        if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');
        const schema = `legacy_test_${crypto.randomUUID().replaceAll('-', '')}`;
        const admin = postgres(databaseUrl, { max: 1 });
        const directory = await mkdtemp(join(tmpdir(), 'legacy-import-'));
        const sqlitePath = join(directory, 'legacy.sqlite');
        const minimalPath = join(directory, 'minimal.sqlite');
        let close: (() => Promise<void>) | undefined;
        try {
            await admin.unsafe(`CREATE SCHEMA "${schema}"`);
            const url = new URL(databaseUrl);
            url.searchParams.set('options', `-c search_path=${schema}`);
            const connection = createDb(url.toString());
            close = connection.close;
            const { db } = connection;
            const migration = {
                migrationsFolder: join(import.meta.dir, 'migrations'),
                migrationsSchema: schema,
            };
            await migrate(db, migration);
            await migrate(db, migration);

            const sqlite = new Database(sqlitePath);
            try {
                sqlite.exec(`
                CREATE TABLE telegram_users (id INTEGER PRIMARY KEY, username TEXT, first_name TEXT NOT NULL, info TEXT NOT NULL, last_seen INTEGER);
                CREATE TABLE chats (id INTEGER PRIMARY KEY, memory TEXT, info TEXT, last_use INTEGER);
                CREATE TABLE chat_members (chat_id INTEGER, user_id INTEGER, last_use INTEGER);
                CREATE TABLE chat_notes (chat_id INTEGER, note_index INTEGER, text TEXT);
                CREATE TABLE chat_opt_out_users (chat_id INTEGER, user_id INTEGER);
                CREATE TABLE messages (id INTEGER, chat_id INTEGER, text TEXT);
                CREATE TABLE config_entries (scope_key TEXT, key TEXT, value TEXT);
                CREATE TABLE chat_characters (chat_id INTEGER PRIMARY KEY, payload TEXT, names TEXT);
                INSERT INTO telegram_users VALUES (1234567890123, 'alice', 'Alice', '{"language_code":"en","nested":{"ok":true}}', 1700000000000),
                    (42, NULL, 'Bob', '{}', NULL);
                INSERT INTO chats VALUES
                    (-1001234567890, 'remember this', '{"id":-1001234567890,"type":"supergroup","title":"Legacy"}', 1700000000000),
                    (-2, '', '{"id":-2,"type":"group","title":"Old group"}', 0),
                    (42, NULL, '{"id":42,"type":"private","first_name":"Bob"}', 0),
                    (-3, NULL, 'not json', 0), (-4, NULL, NULL, 0),
                    (-5, NULL, '{"type":"channel"}', 0), (-6, NULL, '{}', 0);
                INSERT INTO chat_members VALUES
                    (-1001234567890, 42, 1700000000000), (-2, 42, 0), (42, 42, 1700000000001),
                    (-3, 42, 0), (-4, 42, 0), (-5, 42, 0), (-6, 42, 0),
                    (-99, 42, 0), (-2, 999, 0);
                INSERT INTO chat_notes VALUES (-1001234567890, 2, 'second note'), (-1001234567890, 0, 'first note'),
                    (-2, 0, ''), (-3, 0, NULL);
                INSERT INTO chat_opt_out_users VALUES (-1001234567890, 42), (-1001234567890, 1234567890123), (-77, 999);
                INSERT INTO messages VALUES (999, -1001234567890, 'history sentinel');
                INSERT INTO config_entries VALUES
                    ('global', 'ai.model', '"legacy-model"'),
                    ('global', 'ai.prompt', '"legacy global prompt"'),
                    ('global', 'ai.groupChatPromptAddition', '"legacy group addition"'),
                    ('chat:-1001234567890', 'ai.prompt', '"legacy chat prompt"'),
                    ('user:42', 'ai.prompt', '"legacy personal prompt"'),
                    ('user:42', 'profile.about', '"legacy personal note"');
            `);
                sqlite.query('INSERT INTO chat_characters VALUES (?, ?, ?)').run(
                    -1001234567890,
                    JSON.stringify({
                        id: 17,
                        name: 'Aster',
                        description: 'Card description',
                        personality: ['curious', 'warm'],
                        scenario: 'Old scenario',
                        system_prompt: 'Old card system prompt',
                        mes_example: 'Old dialogue',
                        post_history_instructions: 'Old post-history instructions',
                        names: ['ignored payload alias'],
                    }),
                    JSON.stringify(Array.from({ length: 91 }, (_, index) => `Alias ${index}`)),
                );
            } finally {
                sqlite.close();
            }

            await db.insert(settings).values({
                scope: 'global',
                scopeId: 'global',
                key: 'ai.groupChatPromptAddition',
                value: 'current group addition',
            });
            await db
                .insert(chats)
                .values({ id: -2, type: 'group', info: { title: 'Live' }, sendBlocked: true });
            await db
                .insert(chatMembers)
                .values({ chatId: -2, userId: 42, lastSeen: new Date(1800000000000) });
            expect(await importLegacy(db, sqlitePath)).toEqual({
                users: 2,
                chats: 2,
                chatMembers: 2,
                summaries: 3,
                optOuts: 3,
                prompts: 3,
                characterCards: 1,
                profileNotes: 1,
            });
            const expectedUsers = [
                { id: 42, username: null, firstName: 'Bob', info: {}, lastSeen: null },
                {
                    id: 1234567890123,
                    username: 'alice',
                    firstName: 'Alice',
                    info: { language_code: 'en', nested: { ok: true } },
                    lastSeen: new Date(1700000000000),
                },
            ];
            const expectedSummaries = [
                { chatId: -1001234567890, kind: 'memory', content: 'remember this' },
                { chatId: -1001234567890, kind: 'note:0', content: 'first note' },
                { chatId: -1001234567890, kind: 'note:2', content: 'second note' },
            ];
            const expectedOptOuts = [
                { chatId: -1001234567890, userId: 42 },
                { chatId: -1001234567890, userId: 1234567890123 },
                { chatId: -77, userId: 999 },
            ];
            expect(await db.select().from(users).orderBy(users.id)).toEqual(expectedUsers);
            expect(await db.select().from(summaries).orderBy(summaries.kind)).toEqual(
                expectedSummaries,
            );
            expect(await db.select().from(optOuts).orderBy(optOuts.chatId, optOuts.userId)).toEqual(
                expectedOptOuts,
            );
            const effectiveSettings = createSettings(db, {
                models: ['current'],
                defaultModel: 'current',
            });
            expect(await effectiveSettings.resolve(-2, 3)).toMatchObject({
                'ai.model': 'current',
                'ai.prompt': 'legacy global prompt',
                'ai.groupChatPromptAddition': 'current group addition',
            });
            expect((await effectiveSettings.resolve(-1001234567890, 3))['ai.prompt']).toBe(
                'legacy chat prompt',
            );
            expect((await effectiveSettings.resolve(-1001234567890, 42))['ai.prompt']).toBe(
                'legacy personal prompt',
            );
            const storedSettings = await db
                .select()
                .from(settings)
                .orderBy(settings.scope, settings.scopeId, settings.key);
            expect(storedSettings.some((row) => row.key === 'ai.model')).toBe(false);
            expect(storedSettings).toContainEqual({
                scope: 'user',
                scopeId: '42',
                key: 'profile.about',
                value: 'legacy personal note',
            });

            const characters = createCharacters({
                db,
                generateNames: async () => {
                    throw new Error('Import must not generate new aliases');
                },
            });
            const character = await characters.get(-1001234567890);
            if (!character) throw new Error('Character not imported');
            expect(character.names).toEqual(
                Array.from({ length: 91 }, (_, index) => `Alias ${index}`),
            );
            expect(characterInstructions(character).split('\n\n').slice(1)).toEqual([
                'Card description',
                'curious\nwarm',
                'Old scenario',
                'Old card system prompt',
                'Old dialogue',
                'Old post-history instructions',
            ]);

            const expectedChats = [
                {
                    id: -1001234567890,
                    type: 'supergroup',
                    info: { id: -1001234567890, type: 'supergroup', title: 'Legacy' },
                    sendBlocked: false,
                },
                { id: -2, type: 'group', info: { title: 'Live' }, sendBlocked: true },
                {
                    id: 42,
                    type: 'private',
                    info: { id: 42, type: 'private', first_name: 'Bob' },
                    sendBlocked: false,
                },
            ];
            const expectedMembers = [
                { chatId: -1001234567890, userId: 42, lastSeen: new Date(1700000000000) },
                { chatId: -2, userId: 42, lastSeen: new Date(1800000000000) },
                { chatId: 42, userId: 42, lastSeen: new Date(1700000000001) },
            ];
            expect(await db.select().from(chats).orderBy(chats.id)).toEqual(expectedChats);
            expect(
                await db.select().from(chatMembers).orderBy(chatMembers.chatId, chatMembers.userId),
            ).toEqual(expectedMembers);
            for (const table of [conversations, events, updates, usage]) {
                expect(await db.select().from(table)).toEqual([]);
            }
            const noImport = {
                users: 0,
                chats: 0,
                chatMembers: 0,
                summaries: 0,
                optOuts: 0,
                prompts: 0,
                characterCards: 0,
                profileNotes: 0,
            };
            expect(await importLegacy(db, sqlitePath)).toEqual(noImport);
            expect(await db.select().from(chats).orderBy(chats.id)).toEqual(expectedChats);
            expect(
                await db.select().from(chatMembers).orderBy(chatMembers.chatId, chatMembers.userId),
            ).toEqual(expectedMembers);
            expect(
                await db
                    .select()
                    .from(settings)
                    .orderBy(settings.scope, settings.scopeId, settings.key),
            ).toEqual(storedSettings);
            expect(await db.select().from(users).orderBy(users.id)).toEqual(expectedUsers);
            expect(await db.select().from(summaries).orderBy(summaries.kind)).toEqual(
                expectedSummaries,
            );
            expect(await db.select().from(optOuts).orderBy(optOuts.chatId, optOuts.userId)).toEqual(
                expectedOptOuts,
            );

            const minimal = new Database(minimalPath);
            try {
                minimal.exec(`
                CREATE TABLE telegram_users (id INTEGER PRIMARY KEY, first_name TEXT NOT NULL, info TEXT NOT NULL);
                CREATE TABLE chats (id INTEGER PRIMARY KEY);
                INSERT INTO telegram_users VALUES (77, 'Minimal', '{"source":"minimal"}');
                INSERT INTO chats VALUES (-77);
            `);
            } finally {
                minimal.close();
            }
            expect(await importLegacy(db, minimalPath)).toEqual({ ...noImport, users: 1 });
            expect(await importLegacy(db, minimalPath)).toEqual(noImport);
            expect(await db.select().from(users).orderBy(users.id)).toEqual([
                expectedUsers[0],
                {
                    id: 77,
                    username: null,
                    firstName: 'Minimal',
                    info: { source: 'minimal' },
                    lastSeen: null,
                },
                expectedUsers[1],
            ]);
            expect(await db.select().from(summaries).orderBy(summaries.kind)).toEqual(
                expectedSummaries,
            );
            expect(await db.select().from(optOuts).orderBy(optOuts.chatId, optOuts.userId)).toEqual(
                expectedOptOuts,
            );
        } finally {
            if (close) await close();
            await admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
            await admin.end();
            await rm(directory, { recursive: true, force: true });
        }
    },
);
