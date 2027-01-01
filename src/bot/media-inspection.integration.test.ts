import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { createDb } from '../db/client';
import { chats, conversations, events } from '../db/schema';
import { createTelegramPreviews } from '../telegram/previews';
import { formatEvent, rememberMessage } from './events';
import { createMessageInspector } from './media-inspection';

const databaseUrl = process.env.TEST_DATABASE_URL;

test.skipIf(!databaseUrl)(
    'loads one preview for visible media and otherwise returns metadata without downloading',
    async () => {
        const schema = `media_inspection_${crypto.randomUUID().replaceAll('-', '')}`;
        const admin = postgres(databaseUrl!, { onnotice: () => {} });
        const url = new URL(databaseUrl!);
        url.searchParams.set('options', `-c search_path=${schema}`);
        const { db, close } = createDb(url.toString());

        const server = Bun.serve({
            port: 0,
            fetch: () => new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
        });

        try {
            await admin.unsafe(`CREATE SCHEMA ${schema}`);
            await migrate(db, {
                migrationsFolder: join(import.meta.dir, '../db/migrations'),
                migrationsSchema: schema,
            });
            await db.insert(chats).values({ id: -1, type: 'group', info: {} });

            const photo = {
                message_id: 1,
                from: { first_name: 'Alice' },
                caption: 'old',
                photo: [
                    {
                        file_id: 'secret-id',
                        file_unique_id: 'unique-secret',
                        width: 10,
                        height: 10,
                        file_size: 4,
                        extra_metadata: 'kept',
                    },
                ],
                reply_to_message: { message_id: 9, text: 'private reply' },
            };
            await db.insert(events).values([
                {
                    chatId: -1,
                    messageId: 1,
                    kind: 'message',
                    payload: photo,
                    occurredAt: new Date(),
                },
                {
                    chatId: -1,
                    messageId: 1,
                    kind: 'edit',
                    payload: { before: 'old', message: { ...photo, caption: 'new' } },
                    occurredAt: new Date(),
                },
                {
                    chatId: -2,
                    messageId: 2,
                    kind: 'message',
                    payload: { ...photo, message_id: 2 },
                    occurredAt: new Date(),
                },
                {
                    chatId: -1,
                    messageId: 4,
                    kind: 'message',
                    payload: {
                        message_id: 4,
                        document: {
                            file_id: 'pdf-id',
                            file_name: 'agenda.pdf',
                            mime_type: 'application/pdf',
                            file_size: 329,
                            thumbnail: { file_id: 'thumb-id', width: 10, height: 20 },
                        },
                    },
                    occurredAt: new Date(),
                },
                {
                    chatId: -1,
                    messageId: 5,
                    kind: 'message',
                    optedOut: true,
                    payload: { ...photo, message_id: 5 },
                    occurredAt: new Date(),
                },
            ]);
            function reaction(id: number, name: string, emoji: string | null) {
                return {
                    user: { id, first_name: name },
                    new_reaction: emoji ? [{ type: 'emoji', emoji, secret: 'hidden' }] : [],
                };
            }
            await db.insert(events).values([
                {
                    chatId: -1,
                    messageId: 1,
                    kind: 'reaction',
                    payload: reaction(1, 'Alice', '👍'),
                    occurredAt: new Date(1000),
                },
                {
                    chatId: -1,
                    messageId: 1,
                    kind: 'reaction',
                    payload: reaction(1, 'Alice', null),
                    occurredAt: new Date(2000),
                },
                {
                    chatId: -1,
                    messageId: 1,
                    kind: 'reaction',
                    payload: reaction(2, 'Bob', '❤️'),
                    occurredAt: new Date(2000),
                },
                {
                    chatId: -1,
                    messageId: 1,
                    kind: 'reaction',
                    payload: reaction(2, 'Bob', '🔥'),
                    occurredAt: new Date(2000),
                },
                {
                    chatId: -1,
                    messageId: 1,
                    kind: 'reaction',
                    payload: reaction(3, 'Hidden', '👍'),
                    optedOut: true,
                    occurredAt: new Date(3000),
                },
                {
                    chatId: -1,
                    topicId: 9,
                    messageId: 1,
                    kind: 'reaction',
                    payload: reaction(4, 'Other topic', '👍'),
                    occurredAt: new Date(3000),
                },
                {
                    chatId: -1,
                    messageId: 1,
                    kind: 'chat_event',
                    payload: {
                        telegramSummary:
                            'Anonymous reactions updated: [{"reaction":"👍","count":2}]',
                    },
                    occurredAt: new Date(3000),
                },
            ]);
            const [pending] = await db
                .insert(events)
                .values({
                    chatId: -1,
                    messageId: 3,
                    userId: 42,
                    kind: 'message',
                    payload: { message_id: 3, text: 'inspect' },
                    occurredAt: new Date(),
                })
                .returning();
            await db.insert(conversations).values({ chatId: -1, pendingRunEventId: pending!.id });

            let downloads = 0;
            const previews = createTelegramPreviews({
                api: {
                    async getFile(id) {
                        downloads++;
                        return { file_id: id, file_unique_id: 'unique', file_path: 'image' };
                    },
                    async getCustomEmojiStickers() {
                        return [];
                    },
                },
                botToken: 'secret-token',
                telegramApiRoot: server.url.origin,
            });
            const inspect = createMessageInspector({ db, previews });
            const key = { chatId: -1, topicId: 0 };
            const context = {
                supportsImages: true,
                async reservePreview(id: number) {
                    expect(id).toBe(pending!.id);
                    return true;
                },
            };

            const rich = await rememberMessage(
                db,
                6,
                {
                    chat: { id: -1, type: 'group', title: 'Test' },
                    message_id: 6,
                    date: 1,
                    rich_message: {
                        blocks: [
                            { type: 'paragraph', text: ['Build ', { type: 'bold', text: 'log' }] },
                            {
                                type: 'blockquote',
                                blocks: [{ type: 'pre', text: 'run tests\n  42 passed' }],
                            },
                        ],
                    },
                },
                'message',
            );
            const body = 'Build log\nrun tests\n  42 passed';
            expect(formatEvent(rich!.event)).toContain(body);
            expect(rich!.event.searchText).toContain(body);
            const inspected = await inspect(key, { targetRef: 'm6' }, context);
            expect(JSON.parse(inspected.metadata).text).toBe(body);

            const plain = await inspect(
                key,
                { targetRef: 'm1' },
                {
                    ...context,
                    reservePreview: async () => {
                        throw new Error('unexpected reservation');
                    },
                },
            );
            expect(JSON.parse(plain.metadata)).toMatchObject({
                caption: 'new',
                reactions: {
                    named: [{ name: 'Bob', reactions: [{ type: 'emoji', emoji: '🔥' }] }],
                    anonymous: [{ reaction: '👍', count: 2 }],
                    exhaustive: false,
                },
            });
            expect(JSON.parse(plain.metadata).attachments).toBeUndefined();
            expect(downloads).toBe(0);

            const { metadata, preview } = await inspect(
                key,
                { targetRef: 'm1', includeMedia: true },
                {
                    ...context,
                    supportsImages: false,
                },
            );
            expect(preview).toBeUndefined();
            expect(metadata).toContain('new');
            expect(metadata).toContain('extra_metadata');
            expect(metadata).not.toContain('secret-id');
            expect(metadata).not.toContain('unique-secret');
            expect(metadata).not.toContain('private reply');
            expect(downloads).toBe(0);
            expect(metadata).toContain('does not support images');

            const document = await inspect(key, { targetRef: 'm4', includeMedia: true }, context);
            expect(document.preview).toBeUndefined();
            expect(document.metadata).toContain('agenda.pdf');
            expect(document.metadata).toContain('application/pdf');
            expect(document.metadata).toContain('"file_size":329');
            expect(document.metadata).toContain('no supported visual media');
            expect(downloads).toBe(0);

            for (const targetRef of ['m2', 'm5']) {
                const error = await inspect(key, { targetRef }, context).catch(
                    (failure: Error) => failure.message,
                );
                expect(error).toContain('not available');
            }
            expect(
                await inspect(key, { targetRef: 'm9007199254740992' }, context).catch(
                    (error: Error) => error.message,
                ),
            ).toContain('Invalid');

            const result = await inspect(key, { targetRef: 'm1', includeMedia: true }, context);
            expect(result.preview).toEqual({ data: '/9j/2Q==', mimeType: 'image/jpeg' });
            expect(downloads).toBe(1);
            expect(JSON.parse(result.metadata).preview).toEqual({
                status: 'available',
                kind: 'photo',
                still: true,
            });
            const failingPreviews = createTelegramPreviews({
                api: {
                    async getFile() {
                        throw new Error('network failure');
                    },
                    async getCustomEmojiStickers() {
                        return [];
                    },
                },
                botToken: 'secret-token',
            });
            const failingInspector = createMessageInspector({ db, previews: failingPreviews });
            const failed = await failingInspector(
                key,
                { targetRef: 'm1', includeMedia: true },
                context,
            );
            expect(failed.preview).toBeUndefined();
            expect(failed.metadata).toContain('preview could not be loaded');
            const controller = new AbortController();
            controller.abort();
            expect(
                await failingInspector(
                    key,
                    { targetRef: 'm1' },
                    { ...context, signal: controller.signal },
                ).catch((error: Error) => error.name),
            ).toBe('AbortError');
        } finally {
            await server.stop();
            await close();
            await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
            await admin.end();
        }
    },
);
