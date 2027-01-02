import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
    createModels,
    fauxAssistantMessage,
    fauxProvider,
    fauxThinking,
    fauxToolCall,
    getCurrentSystemMessage,
    getCurrentSystemPrompt,
    getCurrentTools,
    type Message,
} from '@earendil-works/pi-ai';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { Api } from 'grammy';
import type { BusinessConnection, ChatFullInfo, Update, User } from 'grammy/types';
import postgres from 'postgres';
import { z } from 'zod';
import { fauxCodemodeCall } from '../agent/codemode-fixture';
import type { AgentSessions } from '../agent';
import type { Transcribe } from '../agent/transcribe';
import { loadBundledSkills } from '../agent/skills';
import { createCharacters } from '../characters';
import { createDb } from '../db/client';
import {
    businessChats,
    chats,
    conversations,
    events,
    optOuts,
    pendingChatReplies,
    replyTraces,
    updates,
    usage,
    workspaces,
} from '../db/schema';
import { createLinkReader } from '../link-reader/client';
import { createSandbox } from '../sandbox';
import { createSettings } from '../settings';
import { createIngestion } from '../telegram/ingestion';

import { startTelemetry } from '../telemetry';
import { readTraceBody } from '../telemetry/collector-fixture';
import { createBudgets, type BudgetLimits } from './budget';
import { openBotRuntime } from './runtime';
import { flushReply } from './reply-fixture';
import { readMemberActivity } from './member-activity';
import { rememberMessage } from './events';
import { recordReplyTraces } from './reply-traces';

type TelegramFailures = {
    sendError?: { code: number; description: string; after?: number };
    memberError?: { code: number; description: string };
    chatInfo?: (chatId: number) => ChatFullInfo | undefined;
    files?: string[];
    documents?: FormData[];
    photos?: FormData[];
    remotePhotos?: unknown[];
    customEmojiRequests?: string[][];
    onChatAction?: (signal: AbortSignal) => Promise<void>;
    onSendMessage?: () => void;
    businessConnections?: Record<string, BusinessConnection>;
};

const databaseUrl = process.env.TEST_DATABASE_URL;
const user = { id: 42, is_bot: false, first_name: 'Alice' } as const;
const privateChat = { id: 42, type: 'private', first_name: 'Alice' } as const;
const group = { id: -100, type: 'supergroup', title: 'Group' } as const;

function message(
    id: number,
    text: string,
    chat: NonNullable<Update['message']>['chat'] = privateChat,
    date = Math.floor(Date.now() / 1000),
): NonNullable<Update['message']> {
    return { message_id: id, date, chat, from: user, text };
}

async function withApp(
    run: (app: Awaited<ReturnType<typeof appFixture>>) => Promise<void>,
    limits: BudgetLimits = {},
) {
    const app = await appFixture(limits);
    try {
        await run(app);
    } finally {
        await app.close();
    }
}

const durableTables = [
    'pi_metadata',
    'pi_record_ids',
    'pi_conversations',
    'pi_entries',
    'pi_tasks',
    'pi_submissions',
    'pi_documents',
    'pi_document_revisions',
] as const;

async function appFixture(
    limits: BudgetLimits,
    contextWindow?: number,
    tracing?: Pick<ReturnType<typeof startTelemetry>, 'telemetry' | 'lookupTrace'>,
    readPage?: ReturnType<typeof createLinkReader>,
    creatorId?: number,
    voice?: { telegramApiRoot: string; transcribe: Transcribe; audioModels: string[] },
) {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');

    const schema = `bot_test_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    const url = new URL(databaseUrl);
    url.searchParams.set('options', `-c search_path=${schema}`);
    const { db, sql, close } = createDb(url.toString());
    const sandbox = createSandbox({
        db,
        readMembersReport: (chatId) => readMemberActivity(db, chatId),
    });
    let sessions: AgentSessions | undefined;
    try {
        await migrate(db, {
            migrationsFolder: join(import.meta.dir, '../db/migrations'),
            migrationsSchema: schema,
        });
        const sent: { chatId: number | string; text: string; options: object }[] = [];
        const editedEphemeral: { text: string }[] = [];
        const edited: Parameters<Api['raw']['editMessageText']>[0][] = [];
        const chatActions: {
            chatId: number | string;
            action: string;
            options: object;
        }[] = [];
        const readBusinessMessages: {
            business_connection_id: string;
            chat_id: number;
            message_id: number;
        }[] = [];
        const deleted: number[] = [];
        const leftChats: unknown[] = [];

        const telegram: TelegramFailures = {};
        const api = new Api('123:test', {
            fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
                const request = new Request(input, init);

                if (request.url.endsWith('/sendPhoto')) {
                    if (request.headers.get('content-type')?.includes('application/json'))
                        telegram.remotePhotos?.push(await request.json());
                    else telegram.photos?.push(await request.formData());
                    return Response.json({
                        ok: true,
                        result: {
                            message_id: 1002,
                            date: Math.floor(Date.now() / 1000),
                            chat: privateChat,
                            photo: [
                                {
                                    file_id: 'photo',
                                    file_unique_id: 'unique-photo',
                                    width: 320,
                                    height: 160,
                                },
                            ],
                        },
                    });
                }

                if (request.url.endsWith('/sendDocument')) {
                    const body = await request.formData();
                    telegram.documents?.push(body);
                    return Response.json({
                        ok: true,
                        result: {
                            message_id: 1001,
                            date: Math.floor(Date.now() / 1000),
                            chat: privateChat,
                            document: {
                                file_id: 'file',
                                file_unique_id: 'unique',
                                file_name: 'report.csv',
                            },
                        },
                    });
                }

                if (request.url.endsWith('/getFile')) {
                    const { file_id: fileId } = await request.json();
                    telegram.files?.push(fileId);
                    return Response.json({
                        ok: true,
                        result: {
                            file_id: fileId,
                            file_unique_id: 'unique',
                            file_path: fileId,
                        },
                    });
                }

                if (request.url.endsWith('/getCustomEmojiStickers')) {
                    const { custom_emoji_ids: ids } = await request.json();
                    telegram.customEmojiRequests?.push(ids);
                    return Response.json({
                        ok: true,
                        result: ids.map((id: string) => ({
                            file_id: 'emoji',
                            file_unique_id: 'emoji-unique',
                            type: 'custom_emoji',
                            width: 1200,
                            height: 800,
                            is_animated: false,
                            is_video: false,
                            custom_emoji_id: id,
                        })),
                    });
                }

                if (request.url.endsWith('/getChat')) {
                    const { chat_id: chatId } = await request.json();
                    const result = telegram.chatInfo?.(chatId);
                    return result
                        ? Response.json({ ok: true, result })
                        : Response.json({
                              ok: false,
                              error_code: 403,
                              description: 'Chat not accessible',
                          });
                }

                if (request.url.endsWith('/getChatMember')) {
                    if (telegram.memberError)
                        return Response.json({
                            ok: false,
                            error_code: telegram.memberError.code,
                            description: telegram.memberError.description,
                        });
                    return Response.json({
                        ok: true,
                        result: { status: 'member', user },
                    });
                }

                if (request.url.endsWith('/leaveChat')) {
                    leftChats.push(await request.json());
                    return Response.json({ ok: true, result: true });
                }

                if (request.url.endsWith('/deleteMessage')) {
                    deleted.push((await request.json()).message_id);
                    return Response.json({ ok: true, result: true });
                }

                if (request.url.endsWith('/sendChatAction')) {
                    const { chat_id: chatId, action, ...options } = await request.json();
                    chatActions.push({ chatId, action, options });
                    await telegram.onChatAction?.(request.signal);
                    return Response.json({ ok: true, result: true });
                }

                if (request.url.endsWith('/editEphemeralMessageText')) {
                    editedEphemeral.push(await request.json());
                    return Response.json({ ok: true, result: true });
                }

                if (request.url.endsWith('/readBusinessMessage')) {
                    readBusinessMessages.push(await request.json());
                    return Response.json({ ok: true, result: true });
                }

                if (request.url.endsWith('/getBusinessConnection')) {
                    const { business_connection_id: id } = await request.json();
                    const found = telegram.businessConnections?.[id];
                    if (!found)
                        return Response.json({
                            ok: false,
                            error_code: 400,
                            description: 'Bad Request: BUSINESS_CONNECTION_INVALID',
                        });
                    return Response.json({ ok: true, result: found });
                }

                if (request.url.endsWith('/editMessageText')) {
                    const edit = await request.json();
                    edited.push(edit);
                    return Response.json({
                        ok: true,
                        result: message(edit.message_id, edit.text),
                    });
                }

                if (!request.url.endsWith('/sendMessage'))
                    throw new Error('Unexpected Telegram request');
                const { chat_id: chatId, text, ...options } = await request.json();
                sent.push({ chatId, text, options });
                telegram.onSendMessage?.();
                if (chatId === privateChat.id && options.ephemeral_message_parameters)
                    return Response.json({
                        ok: false,
                        error_code: 400,
                        description: 'Bad Request: ephemeral send prohibited',
                    });
                const error = telegram.sendError;
                if (error && sent.length > (error.after ?? 0))
                    return Response.json({
                        ok: false,
                        error_code: error.code,
                        description: error.description,
                    });
                return Response.json({
                    ok: true,
                    result: {
                        message_id: 1000 + sent.length,
                        ...(options.ephemeral_message_parameters && {
                            ephemeral_message_id: 2000 + sent.length,
                        }),
                        date: Math.floor(Date.now() / 1000),
                        chat: { id: chatId, type: 'private' },
                        from: { id: 99, is_bot: true, first_name: 'Slusha' },
                        text,
                    },
                });
            },
        });
        const faux = fauxProvider({
            provider: 'opencode-go',
            models: [{ id: 'test', contextWindow, reasoning: true }],
        });
        faux.getModel().thinkingLevelMap = { high: 'high' };
        const models = createModels();
        models.setProvider(faux.provider);
        const settings = createSettings(db, {
            models: voice ? ['test', 'speech'] : ['test'],
            audioModels: voice?.audioModels,
            defaultModel: 'test',
            bundledSkills: await loadBundledSkills(),
        });
        const budgets = createBudgets(db, limits);
        const characters = createCharacters({
            db,
            generateNames: async () => ['Мира'],
            fetch: async (url) => {
                if (url.hostname === 'gateway.chub.ai')
                    return Response.json({
                        data: {
                            nodes: [{ id: 12, name: 'Mira', fullPath: 'author/mira' }],
                        },
                    });
                return Response.json({
                    node: {
                        id: 12,
                        definition: {
                            name: 'Mira',
                            personality: 'A curious stargazer',
                            tavern_personality: 'gentle',
                        },
                    },
                });
            },
        });
        const imageModels = new Set(['test']);
        async function open() {
            const runtime = await openBotRuntime({
                db,
                sql,
                models,
                api,
                settings,
                budgets,
                characters,
                sandbox,
                readPage,
                creatorId,
                imageModels,
                botId: 99,
                botUsername: 'slusha_bot',
                botToken: 'test',
                telegramApiRoot: voice?.telegramApiRoot,
                transcribe: voice?.transcribe,
                adminIds: [42],
                telemetry: tracing?.telemetry,
                lookupTrace: tracing?.lookupTrace,
            });
            sessions = runtime.sessions;
            return runtime;
        }
        let runtime = await open();
        return {
            db,
            faux,
            sent,
            editedEphemeral,
            edited,
            chatActions,
            readBusinessMessages,
            deleted,
            leftChats,
            telegram,
            imageModels,
            async reopen(this: void, whileOffline?: () => Promise<void>) {
                await runtime.sessions.close();
                await whileOffline?.();
                runtime = await open();
            },
            ingest: (update: Update) => runtime.processUpdate(update),
            flushReply: (id: number) => flushReply(db, runtime.processUpdate, id),
            async processUpdate(this: void, update: Update) {
                await runtime.processUpdate(update);
                if (update.message) await flushReply(db, runtime.processUpdate, update.update_id);
            },
            startPendingReplies: () => runtime.processUpdate.startPendingReplies(),
            get actions() {
                return runtime.actions;
            },
            settings,
            budgets,
            get sessions() {
                return runtime.sessions;
            },
            async snapshot(this: void) {
                await sessions!.close();
                for (const table of durableTables) {
                    await sql.unsafe(`DROP TABLE IF EXISTS "${table}_snap"`);
                    await sql.unsafe(`CREATE TABLE "${table}_snap" AS TABLE "${table}"`);
                }
                runtime = await open();
            },
            async restore(this: void) {
                await sessions!.close();
                for (const table of durableTables) {
                    await sql.unsafe(`TRUNCATE "${table}"`);
                    await sql.unsafe(`INSERT INTO "${table}" SELECT * FROM "${table}_snap"`);
                }
                runtime = await open();
            },
            async close() {
                await sessions?.close();
                await sandbox.close();
                await close();
                await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
                await admin.end();
            },
        };
    } catch (error) {
        await sessions?.close();
        await sandbox.close();
        await close();
        await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
        await admin.end();
        throw error;
    }
}

async function seedMessage(db: ReturnType<typeof createDb>['db'], update: Update) {
    await rememberMessage(db, update.update_id, update.message!, 'message');
}

function update(
    id: number,
    text: string,
    chat: NonNullable<Update['message']>['chat'] = privateChat,
    date?: number,
): Update {
    return { update_id: id, message: message(id, text, chat, date) };
}

test.skipIf(!databaseUrl)(
    'the character reminder stays inline after 70 Telegram messages and clears on rotation',
    async () => {
        await withApp(async (app) => {
            const { faux, sent, settings, processUpdate } = app;
            await settings.setOption({ scope: 'global' }, 'ai.contextRotationPercent', 100);
            const transcript: Message[][] = [];
            function capture() {
                faux.setResponses([
                    ({ messages }) => {
                        transcript.push([...messages]);
                        return fauxAssistantMessage([]);
                    },
                ]);
            }
            function reminderIndex(messages: Message[]) {
                return messages.findIndex((message) => {
                    if (message.role !== 'user' || typeof message.content === 'string')
                        return false;
                    const [block] = message.content;
                    return (
                        message.content.length === 1 &&
                        block?.type === 'text' &&
                        block.text === 'Character reminder'
                    );
                });
            }

            faux.setResponses([
                fauxAssistantMessage(
                    [fauxCodemodeCall('send_reply', { text: 'one bot message' })],
                    {
                        stopReason: 'toolUse',
                    },
                ),
            ]);
            await processUpdate(update(1, 'first message'));
            for (let id = 2; id <= 68; id++) {
                await seedMessage(app.db, update(id, `chat message ${id}`));
            }
            capture();
            await processUpdate(update(69, 'seventieth message'));
            expect(reminderIndex(transcript[0]!)).toBe(-1);

            capture();
            await processUpdate(update(70, 'first message after the reminder'));
            const reminded = transcript[1]!;
            expect(reminded[0]?.role).toBe('system');
            expect(reminderIndex(reminded)).toBe(reminded.length - 2);
            expect(JSON.stringify(reminded.at(-1))).toContain('first message after the reminder');

            await app.reopen();
            capture();
            await processUpdate(update(71, 'next message after restart'));
            const resumed = transcript[2]!;
            expect(reminderIndex(resumed)).toBe(reminded.length - 2);
            expect(JSON.stringify(resumed).match(/Character reminder/g)).toHaveLength(1);

            app.sessions.shouldRotate = async () => true;
            capture();
            await processUpdate(update(72, 'after rotation'));
            expect(reminderIndex(transcript[3]!)).toBe(-1);
            expect(sent.map((item) => item.text)).toEqual(['one bot message']);
        });
    },
);

test.skipIf(!databaseUrl)(
    'send_image delegates a direct HTTPS URL to Telegram without shell access',
    async () => {
        await withApp(async ({ faux, telegram, settings, processUpdate, db }) => {
            await settings.setOption({ scope: 'global' }, 'shellEnabled', false);
            const remotePhotos: unknown[] = [];
            telegram.remotePhotos = remotePhotos;
            const url = 'https://example.org/cat.jpg?size=large';
            const code = `
            const url = ${JSON.stringify(url)};
            for(const input of [{},{filename:'cat.jpg',url},{filename:'cat.jpg'}, {url:'http://example.org/cat.jpg'}, {url:'https://localhost/cat.jpg'}, {url:'https://user:pass@example.org/cat.jpg'}]) {
                try { await tools.send_image(input); } catch { continue; }
                throw Error('Invalid source accepted');
            }
            await tools.send_image({url,caption:'Cat',targetRef:'m1'});
        `;
            faux.setResponses([
                fauxAssistantMessage([fauxToolCall('codemode', { code })], {
                    stopReason: 'toolUse',
                }),
                fauxAssistantMessage([]),
            ]);
            await processUpdate(update(1, 'send a photo'));
            expect(remotePhotos).toEqual([
                { chat_id: 42, photo: url, caption: 'Cat', reply_parameters: { message_id: 1 } },
            ]);
            expect(await db.select().from(workspaces)).toHaveLength(0);
            expect(
                await db.select().from(events).where(eq(events.kind, 'bot_message')),
            ).toHaveLength(1);
        });
    },
);

test.skipIf(!databaseUrl)(
    'workspace imports a document, exports transformed data and sends a rendered chart',
    async () => {
        const csv = 'private-row,1\n'.repeat(2000);
        const source = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch: () => new Response(csv),
        });
        const app = await appFixture({}, undefined, undefined, undefined, undefined, {
            telegramApiRoot: source.url.origin,
            transcribe: async () => undefined,
            audioModels: [],
        });
        try {
            const { faux, telegram, processUpdate, db, actions } = app;
            const documents: FormData[] = [],
                photos: FormData[] = [];
            telegram.documents = documents;
            telegram.photos = photos;
            const code = `
            const result = await tools.import_file({ targetRef:'m1',filename:'rows.csv' });
            if (result.bytes !== ${csv.length} || result.path !== '/files/rows.csv') throw Error('import failed');
            await tools.shell({command:'cut -d, -f1 /files/rows.csv > /files/labels.txt'});
            await tools.send_file({filename:'labels.txt'});
            await tools.render_svg({filename:'chart.png',size:320,svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect width="100" height="50" fill="blue"/></svg>'});
            await tools.send_image({filename:'chart.png',targetRef:'m1',caption:'Results'});
        `;
            faux.setResponses([
                fauxAssistantMessage([fauxToolCall('codemode', { code })], {
                    stopReason: 'toolUse',
                }),
                ({ messages }) => {
                    expect(JSON.stringify(messages)).not.toContain('private-row');
                    expect(messages.at(-1)).toMatchObject({ role: 'toolResult', isError: false });
                    return fauxAssistantMessage([]);
                },
            ]);

            await processUpdate({
                update_id: 1,
                message: {
                    ...message(1, 'process this file'),
                    document: { file_id: 'rows', file_unique_id: 'unique', file_name: 'rows.csv' },
                },
            });
            expect(documents).toHaveLength(1);
            expect(photos).toHaveLength(1);
            async function uploaded(body: FormData, key: string) {
                const ref = z.string().parse(body.get(key));
                const file = body.get(ref.slice('attach://'.length));
                if (!(file instanceof File)) throw Error('Missing upload');
                return Buffer.from(await file.arrayBuffer());
            }
            expect((await uploaded(documents[0]!, 'document')).toString()).toBe(
                'private-row\n'.repeat(2000),
            );
            const photo = photos[0]!;
            expect(photo.get('caption')).toBe('Results');
            expect(photo.get('reply_parameters')).toBe('{"message_id":1}');
            const png = await uploaded(photo, 'photo');
            expect(png.readUInt32BE(16)).toBe(320);
            expect(png.readUInt32BE(20)).toBe(160);
            expect(
                (
                    await db
                        .select()
                        .from(events)
                        .where(eq(events.kind, 'bot_message'))
                        .orderBy(events.messageId)
                ).map((row) => row.messageId),
            ).toEqual([1001, 1002]);
            const key = { chatId: 42, topicId: 0 };
            await expect(
                actions.importFile!(
                    { ...key, topicId: 7 },
                    { targetRef: 'm1', filename: 'other.csv' },
                ),
            ).rejects.toThrow('not available');
            await expect(
                actions.renderSvg!(key, {
                    filename: 'unsafe.png',
                    svg: '<svg><image href="file:///etc/hosts"/></svg>',
                }),
            ).rejects.toThrow('standalone');
            await app.settings.setOption({ scope: 'global' }, 'shellEnabled', false);
            await expect(
                actions.sendFile!(key, { filename: 'chart.png', photo: true }),
            ).rejects.toThrow('Shell is disabled');
        } finally {
            await source.stop(true);
            await app.close();
        }
    },
);

test.skipIf(!databaseUrl)(
    'send_file delivers generated CSV once and records the document',
    async () => {
        await withApp(async ({ db, faux, telegram, processUpdate }) => {
            const documents: FormData[] = [];
            telegram.documents = documents;
            const code = String.raw`
                const rows = [['Алиса', 'a,b'], ['line\nbreak', 'a"b'], ['last', '']];
                const content = csv.stringify(rows);
                if (JSON.stringify(csv.parse(content)) !== JSON.stringify(rows)) throw Error('CSV');
                await tools.send_file({ filename: 'report.csv', content, targetRef: 'm1' });
            `;
            faux.setResponses([
                fauxAssistantMessage([fauxToolCall('codemode', { code })], {
                    stopReason: 'toolUse',
                }),
            ]);
            await processUpdate(update(1, 'send a csv'));
            expect(faux.state.callCount).toBe(1);
            expect(documents).toHaveLength(1);
            const body = documents[0]!;
            expect(body.get('chat_id')).toBe('42');
            expect(body.get('reply_parameters')).toBe('{"message_id":1}');
            const ref = z.string().parse(body.get('document'));
            expect(ref).toStartWith('attach://');
            const file = body.get(ref.slice('attach://'.length));
            if (!(file instanceof File)) throw new Error('Missing document');
            expect(file.name).toBe('report.csv');
            expect(await file.text()).toBe('Алиса,"a,b"\r\n"line\nbreak","a""b"\r\nlast,""');
            const [event] = await db.select().from(events).where(eq(events.kind, 'bot_message'));
            expect(event).toMatchObject({
                chatId: 42,
                messageId: 1001,
                payload: { document: { file_id: 'file' } },
            });
        });
    },
);

test.skipIf(!databaseUrl)(
    'send_file rejects paths and keeps DM-only requests private',
    async () => {
        await withApp(async ({ db, faux, telegram, processUpdate }) => {
            await db.insert(chats).values({ id: user.id, type: 'private', info: {} });
            const documents: FormData[] = [];
            telegram.documents = documents;
            faux.setResponses([
                fauxAssistantMessage(
                    [fauxCodemodeCall('send_file', { filename: '../test.txt', content: 'bad' })],
                    { stopReason: 'toolUse' },
                ),
                ({ messages }) => {
                    expect(JSON.stringify(messages.at(-1))).toContain('Invalid text filename');
                    return fauxAssistantMessage(
                        [
                            fauxCodemodeCall('send_file', {
                                filename: 'test.txt',
                                content: 'ok',
                                targetRef: 'm1',
                            }),
                        ],
                        { stopReason: 'toolUse' },
                    );
                },
            ]);
            await processUpdate(update(1, '@slusha_bot reply to me privately', group));
            expect(documents).toHaveLength(1);
            expect(documents[0]!.get('chat_id')).toBe('42');
            expect(documents[0]!.has('reply_parameters')).toBe(false);
        });
    },
);

test.skipIf(!databaseUrl)(
    'send_reply paces a single reply and uses its Telegram reference',
    async () => {
        await withApp(async ({ db, faux, sent, telegram, processUpdate }) => {
            let context = '';
            let persisted = false;
            let typingStartedAt = NaN;
            let sentAt = NaN;

            telegram.onChatAction = async () => {
                typingStartedAt = performance.now();
            };
            telegram.onSendMessage = () => {
                sentAt = performance.now();
            };
            faux.setResponses([
                async (input) => {
                    context = JSON.stringify(input.messages);
                    persisted =
                        (await db.select().from(events).where(eq(events.updateId, 1))).length === 1;
                    return fauxAssistantMessage(
                        [
                            fauxCodemodeCall('send_reply', {
                                targetRef: 'm1',
                                text: 'hello',
                            }),
                        ],
                        { stopReason: 'toolUse' },
                    );
                },
                fauxAssistantMessage('done'),
            ]);

            await processUpdate(update(1, 'hello agent'));

            expect(sentAt - typingStartedAt).toBeGreaterThanOrEqual(490);
            expect(persisted).toBe(true);
            expect(context).toContain('[m1] Alice: hello agent');
            expect(sent).toEqual([
                {
                    chatId: 42,
                    text: 'hello',
                    options: {
                        reply_parameters: { message_id: 1 },
                        link_preview_options: { is_disabled: true },
                    },
                },
            ]);

            const rows = await db.select().from(events);
            expect(rows.map((row) => row.kind)).toEqual(['message', 'bot_message']);
            expect(rows[1]?.messageId).toBe(1001);
        });
    },
);

test.skipIf(!databaseUrl)(
    'repairs a text-only group mention reply and respects silence',
    async () => {
        await withApp(async ({ faux, sent, processUpdate, settings }) => {
            faux.setResponses([
                fauxAssistantMessage('Hello from the group.'),
                (context) => {
                    expect(JSON.stringify(context.messages.at(-1))).toContain(
                        'Your answer was not sent to Telegram',
                    );
                    return fauxAssistantMessage(
                        [
                            fauxCodemodeCall('send_reply', {
                                targetRef: 'm1',
                                text: 'Hello from the group.',
                            }),
                        ],
                        { stopReason: 'toolUse' },
                    );
                },
                fauxAssistantMessage('Hello from the group.'),
            ]);
            await processUpdate(update(1, '@slusha_bot hello', group));
            expect(sent).toEqual([
                {
                    chatId: group.id,
                    text: 'Hello from the group.',
                    options: {
                        reply_parameters: { message_id: 1 },
                        link_preview_options: { is_disabled: true },
                    },
                },
            ]);
            expect(faux.state.callCount).toBe(2);

            faux.setResponses([fauxAssistantMessage([])]);
            await processUpdate(update(2, '@slusha_bot stay silent', group));
            expect(sent).toHaveLength(1);
            expect(faux.state.callCount).toBe(3);

            faux.setResponses([
                fauxAssistantMessage('An unsent answer.'),
                fauxAssistantMessage('Still unsent.'),
            ]);
            await processUpdate(update(3, '@slusha_bot another question', group));
            expect(sent).toHaveLength(1);
            expect(faux.state.callCount).toBe(5);

            faux.setResponses([
                ({ messages }) => {
                    expect(getCurrentSystemPrompt(messages)).toContain('tools.skip({})');
                    return fauxAssistantMessage([fauxCodemodeCall('skip', {})], {
                        stopReason: 'toolUse',
                    });
                },
            ]);
            await processUpdate(update(4, '@slusha_bot no need to reply', group));
            expect(sent).toHaveLength(1);
            expect(faux.state.callCount).toBe(6);

            const target = { scope: 'chat', chatId: group.id } as const;
            await settings.setOption(target, 'tendToReply', ['keyword']);
            await settings.setOption(target, 'tendToReplyProbability', 100);
            faux.setResponses([fauxAssistantMessage('No reply needed.')]);
            await processUpdate(update(5, 'keyword in an ordinary conversation', group));
            expect(faux.state.callCount).toBe(7);
            expect(sent).toHaveLength(1);
        });
    },
);

test.skipIf(!databaseUrl)('replies to anonymous group mentions but not to other bots', async () => {
    await withApp(async ({ faux, sent, processUpdate }) => {
        await processUpdate({
            update_id: 1,
            message: {
                ...message(1, 'Слюша проверка', group),
                from: { id: 100, is_bot: true, first_name: 'Other bot' },
                message_thread_id: 7,
            },
        });
        expect(faux.state.callCount).toBe(0);

        faux.setResponses([
            fauxAssistantMessage(
                [fauxCodemodeCall('send_reply', { targetRef: 'm2', text: 'На связи' })],
                { stopReason: 'toolUse' },
            ),
        ]);
        await processUpdate({
            update_id: 2,
            message: {
                ...message(2, 'Слюша проверка', group),
                from: {
                    id: 1087968824,
                    is_bot: true,
                    first_name: 'Group',
                    username: 'GroupAnonymousBot',
                },
                sender_chat: group,
                message_thread_id: 7,
            },
        });
        expect(sent).toEqual([
            {
                chatId: group.id,
                text: 'На связи',
                options: {
                    reply_parameters: { message_id: 2 },
                    link_preview_options: { is_disabled: true },
                },
            },
        ]);
    });
});

test.skipIf(!databaseUrl)(
    'regular replies debounce the same sender and retain the triggering route',
    async () => {
        const app = await appFixture({});
        try {
            await app.db.insert(chats).values({ id: user.id, type: 'private', info: {} });
            const forum = { ...group, is_forum: true as const };
            function send(id: number, text: string, topic: number, from: User = user) {
                return app.ingest({
                    update_id: id,
                    message: {
                        ...message(id, text, forum),
                        from,
                        message_thread_id: topic,
                        is_topic_message: true,
                    },
                });
            }
            async function pending() {
                return app.db.select().from(pendingChatReplies);
            }
            const before = Date.now();
            await send(1, '@slusha_bot reply to me privately', 1);
            await app.settings.setOption({ scope: 'global' }, 'ai.historyRebuildEvents', 0);
            app.sessions.shouldRotate = async () => true;
            const first = (await pending())[0]!;
            expect(first.dueAt.getTime()).toBeGreaterThanOrEqual(before + 10_000);
            expect(first.dueAt.getTime()).toBeLessThanOrEqual(Date.now() + 10_000);
            expect(first.triggerEventId).toBe(first.eventId);

            await app.db.update(pendingChatReplies).set({ dueAt: new Date(0) });
            await send(2, 'Here are the details', 1);
            const followup = (await pending())[0]!;
            expect(followup.triggerEventId).toBe(first.triggerEventId);
            expect(followup.eventId).not.toBe(first.eventId);
            expect(followup.dueAt.getTime()).toBeGreaterThan(Date.now() + 9_000);

            await send(3, '@slusha_bot Another person', 1, {
                id: 43,
                is_bot: false,
                first_name: 'Bob',
            });
            expect((await pending())[0]!.dueAt).toEqual(followup.dueAt);
            await send(4, '@slusha_bot separate topic', 2);
            expect(await pending()).toHaveLength(2);
            expect((await pending()).find((row) => row.topicId === 1)!.dueAt).toEqual(
                followup.dueAt,
            );
            app.faux.setResponses([
                (context) => {
                    const content = JSON.stringify(context.messages);
                    expect(content).toContain('@slusha_bot reply to me privately');
                    expect(content).toContain('Here are the details');
                    expect(content).toContain('@slusha_bot Another person');
                    return fauxAssistantMessage(
                        [fauxCodemodeCall('send_reply', { text: 'Private answer' })],
                        { stopReason: 'toolUse' },
                    );
                },
                fauxAssistantMessage('done'),
            ]);
            await app.db
                .update(pendingChatReplies)
                .set({ dueAt: new Date(0) })
                .where(eq(pendingChatReplies.topicId, 1));
            const stop = app.startPendingReplies();
            try {
                const deadline = Date.now() + 5000;
                while (
                    !app.sent.some((item) => item.text === 'Private answer') ||
                    (await pending()).some((row) => row.topicId === 1)
                ) {
                    if (Date.now() > deadline)
                        throw new Error('Timed out waiting for pending reply');
                    await Bun.sleep(20);
                }
                expect(app.sent.at(-1)).toMatchObject({ chatId: user.id, text: 'Private answer' });
                expect((await pending()).map((row) => row.topicId)).toEqual([2]);
            } finally {
                await stop();
            }
        } finally {
            await app.close();
        }
    },
);

test.skipIf(!databaseUrl)('queued group replies expire while Slusha is offline', async () => {
    await withApp(async ({ db, ingest, flushReply, reopen, faux }) => {
        await ingest(update(1, '@slusha_bot hello', group));
        expect(await db.select().from(pendingChatReplies)).toHaveLength(1);
        await reopen(async () => {
            await db.update(events).set({ occurredAt: new Date(0) });
        });
        await flushReply(1);
        expect(faux.state.callCount).toBe(0);
        expect(await db.select().from(pendingChatReplies)).toHaveLength(0);
    });
});

test.skipIf(!databaseUrl)(
    'private replies wait once and active follow-ups run immediately',
    async () => {
        const app = await appFixture({});
        try {
            await app.ingest(update(1, 'First message'));
            const [first] = await app.db.select().from(pendingChatReplies);
            expect(first!.dueAt.getTime() - Date.now()).toBeGreaterThan(9_000);

            await app.db.update(pendingChatReplies).set({ dueAt: new Date(0) });
            await app.ingest(update(2, 'More detail'));
            const [next] = await app.db.select().from(pendingChatReplies);
            expect(next!.triggerEventId).toBe(first!.triggerEventId);
            expect(next!.eventId).not.toBe(first!.eventId);
            expect(next!.dueAt.getTime() - Date.now()).toBeGreaterThan(9_000);

            app.faux.setResponses([
                (context) => {
                    const content = JSON.stringify(context.messages);
                    expect(content).toContain('First message');
                    expect(content).toContain('More detail');
                    return fauxAssistantMessage(
                        [fauxCodemodeCall('send_reply', { text: 'First answer' })],
                        { stopReason: 'toolUse' },
                    );
                },
                fauxAssistantMessage('done'),
            ]);
            await app.db.update(pendingChatReplies).set({ dueAt: new Date(0) });
            const stop = app.startPendingReplies();
            try {
                const deadline = Date.now() + 5000;
                while (
                    !app.sent.some((item) => item.text === 'First answer') ||
                    (await app.db.select().from(pendingChatReplies)).length > 0
                ) {
                    if (Date.now() > deadline)
                        throw new Error('Timed out waiting for pending reply');
                    await Bun.sleep(20);
                }
                await stop();
                app.faux.setResponses([
                    fauxAssistantMessage(
                        [fauxCodemodeCall('send_reply', { text: 'Follow-up answer' })],
                        { stopReason: 'toolUse' },
                    ),
                    fauxAssistantMessage('done'),
                ]);
                await app.ingest(update(3, 'Active follow-up'));
                expect(app.sent.at(-1)?.text).toBe('Follow-up answer');
                expect(await app.db.select().from(pendingChatReplies)).toHaveLength(0);

                await app.db
                    .update(events)
                    .set({ occurredAt: new Date(Date.now() - 601_000) })
                    .where(eq(events.kind, 'bot_message'));
                await app.ingest(update(4, 'Back after a break'));
                const [stale] = await app.db.select().from(pendingChatReplies);
                expect(stale!.dueAt.getTime() - Date.now()).toBeGreaterThan(9_000);
            } finally {
                await stop();
            }
        } finally {
            await app.close();
        }
    },
);

test.skipIf(!databaseUrl)(
    'read_link supports pagination and recovers when the summary was not sent to Telegram',
    async () => {
        const directory = await mkdtemp('/tmp/slusha-reader-');
        const socket = join(directory, 'reader.sock');
        const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
        const requests: {
            url: string;
            offset?: number;
            maxChars?: number;
            chatId?: string;
        }[] = [];

        const server = Bun.serve({
            unix: socket,
            async fetch(request) {
                expect(request.method).toBe('POST');
                expect(new URL(request.url).pathname).toBe('/read');
                const body = z
                    .object({
                        url: z.string(),
                        offset: z.number().optional(),
                        maxChars: z.number().optional(),
                        chatId: z.string().optional(),
                    })
                    .parse(await request.json());
                requests.push(body);
                const full = 'First part of transcript. Second part of transcript.';
                const offset = body.offset ?? 0;
                const chunk = offset === 0 ? full.slice(0, 25) : full.slice(offset);
                return Response.json({
                    url,
                    title: 'Video',
                    text: chunk,
                    offset,
                    totalChars: full.length,
                    nextOffset: offset + chunk.length < full.length ? offset + chunk.length : null,
                });
            },
        });

        try {
            const app = await appFixture({}, undefined, undefined, createLinkReader(socket));
            try {
                const text = 'о чём этот ролик?';
                app.faux.setResponses([
                    (context) => {
                        const ref = /"ref":"(link\d+_1)"/.exec(
                            context.messages
                                .flatMap((message) =>
                                    Array.isArray(message.content)
                                        ? message.content.flatMap((block) =>
                                              block.type === 'text' ? [block.text] : [],
                                          )
                                        : [],
                                )
                                .join('\n'),
                        )?.[1];
                        if (!ref) throw new Error('Missing link reference');
                        return fauxAssistantMessage(
                            [
                                fauxToolCall('codemode', {
                                    code: `
                                    let failure;
                                    try {
                                        await tools.read_link({ linkRef: 'https://example.com' });
                                    } catch (error) {
                                        failure = String(error);
                                    }
                                    const first = JSON.parse(await tools.read_link({ linkRef: '${ref}' }));
                                    const rest = JSON.parse(await tools.read_link({ linkRef: '${ref}', offset: first.nextOffset }));
                                    return [failure, first.text + rest.text];
                                `,
                                }),
                            ],
                            { stopReason: 'toolUse' },
                        );
                    },
                    (context) => {
                        const result = JSON.stringify(context.messages.at(-1));
                        expect(result).toContain('No such link in the current request');
                        expect(result).toContain(
                            'First part of transcript. Second part of transcript.',
                        );
                        return fauxAssistantMessage('The video is about focus.');
                    },
                    (context) => {
                        expect(JSON.stringify(context.messages.at(-1))).toContain(
                            'Your answer was not sent to Telegram',
                        );
                        return fauxAssistantMessage(
                            [
                                fauxCodemodeCall('send_reply', {
                                    text: 'The video is about focus.',
                                    targetRef: 'm1',
                                }),
                            ],
                            { stopReason: 'toolUse' },
                        );
                    },
                    fauxAssistantMessage('done'),
                ]);
                await app.processUpdate({
                    update_id: 1,
                    message: {
                        ...message(1, `@slusha_bot ${text}`, group),
                        entities: [{ type: 'text_link', offset: 23, length: 5, url }],
                    },
                });

                app.faux.setResponses([
                    fauxAssistantMessage([fauxCodemodeCall('read_link', { linkRef: 'link1_1' })], {
                        stopReason: 'toolUse',
                    }),
                    (context) => {
                        expect(JSON.stringify(context.messages.at(-1))).toContain(
                            'No such link in the current request',
                        );
                        return fauxAssistantMessage([]);
                    },
                ]);
                await app.processUpdate(update(2, 'Hello again'));
                app.faux.setResponses([
                    (context) => {
                        const ref = /"ref":"(link\d+_1)"/.exec(
                            JSON.stringify(context.messages.at(-1)?.content).replaceAll('\\"', '"'),
                        )?.[1];
                        if (!ref) throw new Error('Missing follow-up link reference');
                        return fauxAssistantMessage(
                            [fauxCodemodeCall('read_link', { linkRef: ref })],
                            {
                                stopReason: 'toolUse',
                            },
                        );
                    },
                    fauxAssistantMessage([]),
                ]);
                await app.processUpdate(update(3, '@slusha_bot summarize that', group));
                expect(app.sent).toEqual([
                    {
                        chatId: group.id,
                        text: 'The video is about focus.',
                        options: {
                            reply_parameters: { message_id: 1 },
                            link_preview_options: { is_disabled: true },
                        },
                    },
                ]);
                expect(requests).toEqual([
                    { url, chatId: String(group.id) },
                    { url, offset: 25, chatId: String(group.id) },
                    { url, chatId: String(group.id) },
                ]);
            } finally {
                await app.close();
            }
        } finally {
            await server.stop(true);
            await rm(directory, { force: true, recursive: true });
        }
    },
);

test.skipIf(!databaseUrl)(
    'send_reply paces replies and plain posts in a topic at 120 wpm',
    async () => {
        await withApp(async ({ db, faux, sent, chatActions, telegram, processUpdate }) => {
            const sendTimes: number[] = [];
            telegram.onSendMessage = () => {
                sendTimes.push(performance.now());
            };
            faux.setResponses([
                fauxAssistantMessage(
                    [
                        fauxToolCall('codemode', {
                            code: `
                            await tools.send_reply({ targetRef: 'm1', text: 'First' });
                            await tools.send_reply({ text: 'Second message' });
                        `,
                        }),
                    ],
                    { stopReason: 'toolUse' },
                ),
                fauxAssistantMessage('done'),
            ]);

            await processUpdate({
                update_id: 1,
                message: {
                    ...message(1, '@slusha_bot', group),
                    is_topic_message: true,
                    message_thread_id: 7,
                },
            });

            expect(sent).toEqual([
                {
                    chatId: group.id,
                    text: 'First',
                    options: {
                        message_thread_id: 7,
                        reply_parameters: { message_id: 1 },
                        link_preview_options: { is_disabled: true },
                    },
                },
                {
                    chatId: group.id,
                    text: 'Second message',
                    options: { message_thread_id: 7, link_preview_options: { is_disabled: true } },
                },
            ]);
            expect(sendTimes[1]! - sendTimes[0]!).toBeGreaterThanOrEqual(990);
            expect(chatActions).toEqual([
                {
                    chatId: group.id,
                    action: 'typing',
                    options: { message_thread_id: 7 },
                },
                {
                    chatId: group.id,
                    action: 'typing',
                    options: { message_thread_id: 7 },
                },
            ]);
            const rows = await db
                .select({
                    chatId: events.chatId,
                    topicId: events.topicId,
                    messageId: events.messageId,
                })
                .from(events)
                .where(eq(events.kind, 'bot_message'))
                .orderBy(events.messageId);
            expect(rows).toEqual([
                { chatId: group.id, topicId: 7, messageId: 1001 },
                { chatId: group.id, topicId: 7, messageId: 1002 },
            ]);
        });
    },
);

test.skipIf(!databaseUrl)('leave_chat leaves only the current group or supergroup', async () => {
    await withApp(async ({ faux, leftChats, processUpdate }) => {
        function runTool(code: string, expected: string) {
            faux.setResponses([
                fauxAssistantMessage([fauxToolCall('codemode', { code })], {
                    stopReason: 'toolUse',
                }),
                ({ messages }) => {
                    const result = messages.at(-1);
                    expect(result).toMatchObject({
                        role: 'toolResult',
                        isError: false,
                    });
                    expect(JSON.stringify(result?.content)).toContain(expected);
                    return fauxAssistantMessage('done');
                },
            ]);
        }

        runTool(`return 'leave_chat' in tools ? 'exposed' : 'hidden';`, 'hidden');
        await processUpdate(update(1, 'hello'));
        expect(leftChats).toEqual([]);

        runTool('return await tools.leave_chat({});', 'Left the chat');
        await processUpdate(update(2, '@slusha_bot', { id: -200, type: 'group', title: 'Group' }));

        runTool('return await tools.leave_chat({});', 'Left the chat');
        await processUpdate({
            update_id: 3,
            message: {
                ...message(3, '@slusha_bot', group),
                is_topic_message: true,
                message_thread_id: 7,
            },
        });
        expect(leftChats).toEqual([{ chat_id: -200 }, { chat_id: group.id }]);
    });
});

test.skipIf(!databaseUrl)('the agent can edit its automatically loaded agent.md', async () => {
    await withApp(async ({ faux, processUpdate }) => {
        const prompts: string[] = [];
        faux.setResponses([
            ({ messages }) => {
                prompts.push(getCurrentSystemPrompt(messages));
                return fauxAssistantMessage(
                    [
                        fauxCodemodeCall('shell', {
                            command: "echo 'Prefer short answers.' > agent.md",
                        }),
                    ],
                    { stopReason: 'toolUse' },
                );
            },
            ({ messages }) => {
                prompts.push(getCurrentSystemPrompt(messages));
                return fauxAssistantMessage('done');
            },
            ({ messages }) => {
                prompts.push(getCurrentSystemPrompt(messages));
                return fauxAssistantMessage(
                    [fauxCodemodeCall('shell', { command: 'rm agent.md' })],
                    {
                        stopReason: 'toolUse',
                    },
                );
            },
            ({ messages }) => {
                prompts.push(getCurrentSystemPrompt(messages));
                return fauxAssistantMessage('done');
            },
        ]);

        await processUpdate(update(1, 'Keep replies brief.'));
        await processUpdate(update(2, 'Forget that preference.'));

        expect(prompts).toHaveLength(4);
        expect(prompts[0]).toContain('/home/user/agent.md');
        expect(prompts[0]).toContain('automatically loaded');
        expect(prompts[0]).toContain('create or edit it with tools.shell');
        expect(prompts[0]).not.toContain('Prefer short answers.');
        expect(prompts[1]).toContain('Prefer short answers.');
        expect(prompts[2]).toContain('Prefer short answers.');
        expect(prompts[3]).not.toContain('Prefer short answers.');
    });
});

test.skipIf(!databaseUrl)('sends Markdown replies with link previews only on request', async () => {
    await withApp(async ({ faux, sent, processUpdate }) => {
        const markdown =
            '🧪 **Results**: use `x_y` ([docs](https://example.com)).\nUnclosed **bold';
        faux.setResponses([
            fauxAssistantMessage(
                [
                    fauxToolCall('codemode', {
                        code: `
                            await tools.send_reply({ targetRef: 'm1', text: ${JSON.stringify(markdown)} });
                            await tools.send_reply({ text: '[More docs](https://example.com/more)', linkPreview: true });
                        `,
                    }),
                ],
                { stopReason: 'toolUse' },
            ),
            fauxAssistantMessage('done'),
        ]);

        await processUpdate(update(1, 'show the results'));

        expect(sent).toEqual([
            {
                chatId: 42,
                text: '🧪 Results: use x_y (docs).\nUnclosed **bold',
                options: {
                    reply_parameters: { message_id: 1 },
                    link_preview_options: { is_disabled: true },
                    entities: [
                        { type: 'bold', offset: 3, length: 7 },
                        { type: 'code', offset: 16, length: 3 },
                        {
                            type: 'text_link',
                            offset: 21,
                            length: 4,
                            url: 'https://example.com',
                        },
                    ],
                },
            },
            {
                chatId: 42,
                text: 'More docs',
                options: {
                    link_preview_options: { is_disabled: false },
                    entities: [
                        {
                            type: 'text_link',
                            offset: 0,
                            length: 9,
                            url: 'https://example.com/more',
                        },
                    ],
                },
            },
        ]);
    });
});

test.skipIf(!databaseUrl)(
    'forwarded messages keep the sender and original author distinct in model input and history',
    async () => {
        await withApp(async ({ actions, faux, processUpdate, settings }) => {
            await settings.setOption(
                { scope: 'chat', chatId: group.id },
                'randomReplyProbability',
                0,
            );
            const number = '123457';
            const forwarded = {
                ...message(1, number, group),
                forward_origin: {
                    type: 'user',
                    date: 1,
                    sender_user: { id: 99, is_bot: true, first_name: 'Slusha' },
                },
                reply_to_message: undefined,
            } as const;
            await processUpdate({ update_id: 1, message: forwarded });
            await processUpdate(update(2, number, group));

            let modelInput: string[] = [];
            faux.setResponses([
                (input) => {
                    modelInput = input.messages.flatMap((entry) => {
                        if (entry.role !== 'user') return [];
                        if (typeof entry.content === 'string') return [entry.content];
                        return entry.content.flatMap((part) =>
                            part.type === 'text' ? [part.text] : [],
                        );
                    });
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate({
                update_id: 3,
                message: {
                    ...message(3, 'Slusha, who originally sent this?', group),
                    reply_to_message: forwarded,
                },
            });

            const attribution = `[m1] Alice (forwarded from "Slusha"): ${number}`;
            const direct = `[m2] Alice: ${number}`;
            const replyContext = `Reply context ${attribution}`;
            const history = await actions.history!({ chatId: group.id, topicId: 0 }, {});
            expect(history).toContain(attribution);
            expect(history).toContain(direct);
            expect(history).toContain(replyContext);
            expect(modelInput).toContain(attribution);
            expect(modelInput).toContain(direct);
            expect(modelInput.at(-1)).toContain(replyContext);
        });
    },
);

test.skipIf(!databaseUrl)(
    'forum posts omit implicit replies to the topic root in model input and history',
    async () => {
        await withApp(async ({ actions, faux, processUpdate, settings }) => {
            await settings.setOption(
                { scope: 'chat', chatId: group.id },
                'randomReplyProbability',
                0,
            );
            const forum = { ...group, is_forum: true } as const;
            const topic = { is_topic_message: true, message_thread_id: 7 } as const;
            const root = {
                ...message(7, '', forum),
                ...topic,
                forum_topic_created: { name: 'Trainings', icon_color: 0x6fb9f0 },
                reply_to_message: undefined,
            };
            const post = {
                ...message(8, 'Practice starts at six', forum),
                ...topic,
                reply_to_message: undefined,
            };
            await processUpdate({
                update_id: 8,
                message: { ...post, reply_to_message: root },
            });
            await processUpdate({
                update_id: 9,
                message: {
                    ...message(9, 'Topic quote', forum),
                    ...topic,
                    reply_to_message: root,
                    quote: { text: 'Trainings', position: 0, is_manual: true },
                },
            });

            let modelInput = '';
            faux.setResponses([
                (input) => {
                    modelInput = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate({
                update_id: 10,
                message: {
                    ...message(10, 'Slusha, what time?', forum),
                    ...topic,
                    reply_to_message: post,
                },
            });

            const history = await actions.history!({ chatId: forum.id, topicId: 7 }, {});
            for (const transcript of [modelInput, history]) {
                expect(transcript).toContain('[m8] Alice: Practice starts at six');
                expect(transcript).toContain('[m9] Alice (reply to m7): Topic quote');
                expect(transcript).toContain('Selected quote: **Trainings**');
                expect(transcript).toContain('[m10] Alice (reply to m8): Slusha, what time?');
                expect(transcript).toContain('Reply context [m8] Alice: Practice starts at six');
                expect(transcript.match(/Reply context \[m7\]/g)).toHaveLength(1);
            }
        });
    },
);

test.skipIf(!databaseUrl)(
    'group DM requests reply only to the sender, using group context',
    async () => {
        await withApp(async ({ db, faux, sent, chatActions, telegram, processUpdate }) => {
            const groupText = 'The tickets are valid for both days.';
            const ask = 'slusha explain this to me in dm';
            await processUpdate(update(1, ask, group));
            expect(sent).toEqual([]); // The sender has not opened a DM with the bot yet.
            await processUpdate(update(2, '/start'));
            sent.length = 0;
            const topic = { is_topic_message: true, message_thread_id: 7 } as const;
            await seedMessage(db, {
                update_id: 3,
                message: { ...message(3, groupText, group), ...topic },
            });

            function answer(text: string) {
                return fauxAssistantMessage(
                    [fauxCodemodeCall('send_reply', { targetRef: 'm3', text })],
                    { stopReason: 'toolUse' },
                );
            }
            let context = '';
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return answer('One ticket covers both days.');
                },
                fauxAssistantMessage('done'),
            ]);
            await processUpdate({
                update_id: 4,
                message: {
                    ...message(4, 'slusha', group),
                    ...topic,
                    reply_to_message: {
                        ...message(1, ask, group),
                        ...topic,
                        reply_to_message: undefined,
                    },
                },
            });
            expect(context).toContain(groupText);
            expect(sent).toEqual([
                {
                    chatId: user.id,
                    text: 'One ticket covers both days.',
                    options: { link_preview_options: { is_disabled: true } },
                },
            ]);
            expect(chatActions).toEqual([{ chatId: user.id, action: 'typing', options: {} }]);
            const replies = await db.select().from(events).where(eq(events.kind, 'bot_message'));
            expect(replies.map(({ chatId, topicId }) => ({ chatId, topicId }))).toEqual([
                { chatId: user.id, topicId: 0 },
            ]);

            telegram.sendError = {
                code: 403,
                description: 'Forbidden: bot was blocked by the user',
            };
            faux.setResponses([answer('Private content'), fauxAssistantMessage('done')]);
            await processUpdate(update(5, ask, { ...group, type: 'group' }));
            expect(sent.map(({ chatId }) => chatId)).toEqual([user.id, user.id]);
        });
    },
);

test.skipIf(!databaseUrl)(
    'send_dm uses the current group requester, not the reply target, and keeps delivered chunks in DM history',
    async () => {
        await withApp(async ({ actions, faux, sent, telegram, processUpdate }) => {
            const otherUser = { ...user, id: 43, first_name: 'Bob' };
            const otherChat = {
                ...privateChat,
                id: otherUser.id,
                first_name: otherUser.first_name,
            };
            await processUpdate({
                update_id: 1,
                message: { ...message(1, '/start', otherChat), from: otherUser },
            });
            sent.length = 0;

            async function ask(id: number, text = 'Private answer') {
                faux.setResponses([
                    fauxAssistantMessage([fauxCodemodeCall('send_dm', { text })], {
                        stopReason: 'toolUse',
                    }),
                    fauxAssistantMessage('done'),
                ]);
                await processUpdate({
                    update_id: id,
                    message: {
                        ...message(id, 'slusha, tell me one-on-one', group),
                        reply_to_message: {
                            ...message(5, 'What about the tickets?', group),
                            from: otherUser,
                            reply_to_message: undefined,
                        },
                    },
                });
            }
            await ask(2);
            expect(sent).toEqual([]);

            await processUpdate(update(3, '/start'));
            sent.length = 0;
            await ask(4);
            expect(sent).toEqual([
                {
                    chatId: user.id,
                    text: 'Private answer',
                    options: { link_preview_options: { is_disabled: true } },
                },
            ]);

            const firstChunk = 'A'.repeat(4096);
            const failedChunk = 'Undelivered private text';
            telegram.sendError = {
                code: 400,
                description: 'Bad Request: message is too long',
                after: 2,
            };
            await ask(5, `${firstChunk}${failedChunk}`);
            expect(sent.slice(1).map(({ chatId, text }) => ({ chatId, text }))).toEqual([
                { chatId: user.id, text: firstChunk },
                { chatId: user.id, text: failedChunk },
            ]);
            const dmHistory = await actions.history!({ chatId: user.id, topicId: 0 }, {});
            const groupHistory = await actions.history!({ chatId: group.id, topicId: 0 }, {});
            expect(dmHistory).toContain('Private answer');
            expect(dmHistory).toContain(firstChunk);
            expect(dmHistory).not.toContain(failedChunk);
            expect(groupHistory).not.toContain('Private answer');
            expect(groupHistory).not.toContain(firstChunk);
        });
    },
);

test.skipIf(!databaseUrl)(
    'creator DMs use the fixed private chat without leaking to the source',
    async () => {
        const creator = { ...user, id: 43, first_name: 'Creator' };
        const creatorChat = { ...privateChat, id: creator.id, first_name: creator.first_name };
        const app = await appFixture({}, undefined, undefined, undefined, creator.id);
        try {
            await app.processUpdate({
                update_id: 1,
                message: { ...message(1, '/start', creatorChat), from: creator },
            });
            app.sent.length = 0;
            await app.settings.setOption(
                { scope: 'chat', chatId: group.id },
                'randomReplyProbability',
                0,
            );
            await app.settings.setOption(
                { scope: 'chat', chatId: group.id },
                'tendToReplyProbability',
                0,
            );
            function sendCreator(text: string) {
                app.faux.setResponses([
                    ({ messages }) => {
                        expect(getCurrentSystemPrompt(messages)).toContain('to: "creator"');
                        return fauxAssistantMessage(
                            [fauxCodemodeCall('send_dm', { to: 'creator', text })],
                            { stopReason: 'toolUse' },
                        );
                    },
                    fauxAssistantMessage('done'),
                ]);
            }
            sendCreator('A bug report');
            await app.processUpdate(
                update(2, "tell you're creator this does not work privately", group),
            );
            expect(app.sent).toEqual([{ chatId: creator.id, text: 'A bug report', options: {} }]);
            expect(await app.actions.history!({ chatId: creator.id, topicId: 0 }, {})).toContain(
                'A bug report',
            );
            expect(await app.actions.history!({ chatId: group.id, topicId: 0 }, {})).not.toContain(
                'A bug report',
            );

            sendCreator('Another report');
            const other = { ...user, id: 44, first_name: 'Bob' };
            await app.processUpdate({
                update_id: 3,
                message: {
                    ...message(3, 'Please report this', { ...privateChat, id: other.id }),
                    from: other,
                },
            });
            expect(app.sent.at(-1)).toEqual({
                chatId: creator.id,
                text: 'Another report',
                options: {},
            });
            expect(await app.actions.history!({ chatId: other.id, topicId: 0 }, {})).not.toContain(
                'Another report',
            );

            app.telegram.sendError = {
                code: 403,
                description: 'Forbidden: bot was blocked by the user',
            };
            sendCreator('Undelivered report');
            await app.processUpdate(update(4, 'tell your creator another bug', group));
            expect(app.sent.at(-1)).toEqual({
                chatId: creator.id,
                text: 'Undelivered report',
                options: {},
            });
            expect(app.sent.map(({ chatId }) => chatId)).toEqual([
                creator.id,
                creator.id,
                creator.id,
            ]);
            expect(
                await app.actions.history!({ chatId: creator.id, topicId: 0 }, {}),
            ).not.toContain('Undelivered report');

            const calls = app.faux.state.callCount;
            await app.processUpdate(
                update(5, 'tell your creator and reply to me privately', group),
            );
            expect(app.faux.state.callCount).toBe(calls);
        } finally {
            await app.close();
        }
    },
);

test.skipIf(!databaseUrl)(
    'a reminder requested from a group can be listed in private and fires there after restart',
    async () => {
        await withApp(async ({ db, faux, sent, processUpdate, reopen }) => {
            await processUpdate(update(1, '/start'));
            sent.length = 0;
            await seedMessage(db, update(2, 'The workshop registration opens tomorrow.', group));
            const deadline = Date.now() + 4_000;
            let groupListing = '';
            faux.setResponses([
                fauxAssistantMessage([fauxCodemodeCall('list_reminders', {})], {
                    stopReason: 'toolUse',
                }),
                (input) => {
                    groupListing = JSON.stringify(input.messages.at(-1));
                    return fauxAssistantMessage(
                        [
                            fauxCodemodeCall('schedule_reminder', {
                                text: 'Register for the workshop',
                                dueAt: new Date(deadline).toISOString(),
                            }),
                        ],
                        { stopReason: 'toolUse' },
                    );
                },
                fauxAssistantMessage(
                    [fauxCodemodeCall('send_dm', { text: 'I’ll remind you here.' })],
                    { stopReason: 'toolUse' },
                ),
                fauxAssistantMessage('done'),
            ]);
            await processUpdate(update(3, 'Slusha, remind me about this tomorrow', group));
            expect(groupListing).toContain('now');
            expect(sent).toEqual([
                {
                    chatId: user.id,
                    text: 'I’ll remind you here.',
                    options: { link_preview_options: { is_disabled: true } },
                },
            ]);

            let listing = '';
            let dmPrompt = '';
            faux.setResponses([
                ({ messages }) => {
                    dmPrompt = getCurrentSystemPrompt(messages);
                    return fauxAssistantMessage(
                        [
                            fauxToolCall('codemode', {
                                code: `return (await tools.list_reminders({})) + ('send_dm' in tools ? ' / send_dm exposed' : ' / send_dm hidden');`,
                            }),
                        ],
                        { stopReason: 'toolUse' },
                    );
                },
                (input) => {
                    listing = JSON.stringify(input.messages.at(-1));
                    return fauxAssistantMessage([]);
                },
            ]);
            await processUpdate(update(4, 'List my reminders'));
            expect(listing).toContain('Register for the workshop');
            expect(listing).toContain(' / send_dm hidden');
            expect(dmPrompt).not.toContain('tools.send_dm');

            let dueInput = '';
            faux.setResponses([
                (input) => {
                    dueInput = JSON.stringify(input.messages.at(-1));
                    return fauxAssistantMessage(
                        [
                            fauxCodemodeCall('send_reply', {
                                text: 'Time to register for the workshop!',
                            }),
                        ],
                        { stopReason: 'toolUse' },
                    );
                },
            ]);
            await reopen(async () => {
                expect(Date.now()).toBeLessThan(deadline);
                await Bun.sleep(deadline - Date.now() + 50);
            });
            const deliveryDeadline = Date.now() + 5_000;
            while (!sent.some(({ text }) => text.startsWith('Time to '))) {
                if (Date.now() > deliveryDeadline)
                    throw new Error('Timed out waiting for reminder delivery');
                await Bun.sleep(10);
            }
            expect(dueInput).toContain('Scheduled reminder triggered');
            expect(dueInput).toContain('Register for the workshop');
            expect(dueInput).not.toContain('sourceRef');
            expect(sent.slice(1)).toEqual([
                {
                    chatId: user.id,
                    text: 'Time to register for the workshop!',
                    options: { link_preview_options: { is_disabled: true } },
                },
            ]);
            const triggers = await db.select().from(events).where(eq(events.kind, 'reminder'));
            expect(triggers.map(({ chatId, topicId }) => ({ chatId, topicId }))).toEqual([
                { chatId: user.id, topicId: 0 },
            ]);

            let dmTranscript = '';
            let dmHistory = '';
            faux.setResponses([
                ({ messages }) => {
                    dmTranscript = JSON.stringify(
                        messages.filter(({ role }) => role === 'assistant'),
                    );
                    return fauxAssistantMessage([fauxCodemodeCall('history', {})], {
                        stopReason: 'toolUse',
                    });
                },
                ({ messages }) => {
                    dmHistory = JSON.stringify(messages.at(-1));
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate(update(5, 'What was the reminder?'));
            expect(dmTranscript).not.toContain('I’ll remind you here.');
            expect(dmTranscript).toContain('Time to register for the workshop!');
            expect(dmHistory).toContain('I’ll remind you here.');
            expect(dmHistory).toContain('Time to register for the workshop!');
            expect(dmHistory).toContain('Previously triggered scheduled reminder');
        });
    },
    15_000,
);

test.skipIf(!databaseUrl)(
    'a due reminder becomes a single agent turn after restart and canceled reminders do not fire',
    async () => {
        await withApp(async ({ db, faux, sent, processUpdate, reopen }) => {
            const deadline = Date.now() + 4_000;
            function schedule(text: string, at: number) {
                return fauxCodemodeCall('schedule_reminder', {
                    text,
                    dueAt: new Date(at).toISOString(),
                });
            }
            let scheduled = '';
            faux.setResponses([
                fauxAssistantMessage(
                    [
                        schedule('Water the plants', deadline),
                        schedule('Water the plants', deadline),
                    ],
                    {
                        stopReason: 'toolUse',
                    },
                ),
                (input) => {
                    scheduled = JSON.stringify(input.messages);
                    return fauxAssistantMessage([]);
                },
                fauxAssistantMessage([schedule('Take out the recycling', deadline - 100)], {
                    stopReason: 'toolUse',
                }),
                fauxAssistantMessage([]),
            ]);
            await processUpdate(update(1, 'Remind me to water the plants'));
            await processUpdate(update(2, 'Remind me to take out the recycling'));
            const [source] = await db.select().from(events).where(eq(events.updateId, 2));
            if (!source) throw new Error('Missing scheduling message');
            const canceledId = `r${source.id}`;
            let listing = '';
            let confirmation = '';
            faux.setResponses([
                fauxAssistantMessage([fauxCodemodeCall('list_reminders', {})], {
                    stopReason: 'toolUse',
                }),
                (input) => {
                    listing = JSON.stringify(input.messages.at(-1));
                    return fauxAssistantMessage(
                        [fauxCodemodeCall('cancel_reminder', { id: canceledId })],
                        {
                            stopReason: 'toolUse',
                        },
                    );
                },
                (input) => {
                    confirmation = JSON.stringify(input.messages.at(-1));
                    return fauxAssistantMessage([]);
                },
            ]);
            await processUpdate(update(3, 'Cancel the recycling reminder'));
            expect(scheduled).toContain('was already scheduled');
            expect(listing.match(/Water the plants/g)).toHaveLength(1);
            expect(listing).toContain('Take out the recycling');
            expect(confirmation).toContain(`Canceled reminder ${canceledId}`);
            expect(sent).toHaveLength(0);

            let dueInput = '';
            faux.setResponses([
                (input) => {
                    dueInput = JSON.stringify(input.messages.at(-1));
                    return fauxAssistantMessage(
                        [
                            fauxCodemodeCall('send_reply', {
                                targetRef: 'm1',
                                text: 'Time to water the plants!',
                            }),
                        ],
                        { stopReason: 'toolUse' },
                    );
                },
            ]);
            await reopen(async () => {
                expect(Date.now()).toBeLessThan(deadline);
                await Bun.sleep(deadline - Date.now() + 50);
            });
            const deliveryDeadline = Date.now() + 5_000;
            while (!sent.some(({ text }) => text.startsWith('Time to '))) {
                if (Date.now() > deliveryDeadline)
                    throw new Error('Timed out waiting for reminder delivery');
                await Bun.sleep(10);
            }
            expect(dueInput).toContain(
                'Scheduled reminder triggered (not a new Telegram message).',
            );
            expect(dueInput).toContain('Water the plants');
            expect(dueInput).toContain('m1');
            expect(dueInput).not.toContain('Take out the recycling');
            expect(sent.map(({ text }) => text)).toEqual(['Time to water the plants!']);
            const triggers = await db.select().from(events).where(eq(events.kind, 'reminder'));
            expect(triggers).toHaveLength(1);
            expect(triggers[0]?.updateId).toBeNull();
        });
    },
    15_000,
);

test.skipIf(!databaseUrl)(
    'Langfuse receives the model transcript and delivered replies but not opted-out messages',
    async () => {
        const exports: string[] = [];
        const collector = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            async fetch(request) {
                exports.push(await readTraceBody(request));
                return Response.json({});
            },
        });
        const tracing = startTelemetry({
            LANGFUSE_BASE_URL: collector.url.origin,
            LANGFUSE_PUBLIC_KEY: 'test',
            LANGFUSE_SECRET_KEY: 'test',
        });

        const groupTitle = 'Project Слюша 🧪';
        const code = `await tools.send_reply({ targetRef: 'm6', text: 'delivered reply sentinel' });
return ['raw codemode', 'result sentinel'].join(' ');`;
        try {
            const app = await appFixture({}, 1000, tracing);
            try {
                app.imageModels.clear();
                const bob = { id: 43, is_bot: false, first_name: 'Bob' };
                const target = { scope: 'chat', chatId: group.id } as const;
                await app.settings.setOption(target, 'randomReplyProbability', 0);
                await app.settings.setOption(target, 'ai.prompt', 'system instruction sentinel');
                await app.processUpdate(update(1, '/optout', group));
                const hidden = {
                    ...message(2, 'opted-out sentinel', group),
                    reply_to_message: undefined,
                };
                await app.processUpdate({ update_id: 2, message: hidden });
                await app.processUpdate({
                    update_id: 3,
                    message: {
                        ...message(3, 'visible history sentinel', group),
                        from: bob,
                        reply_to_message: hidden,
                        quote: { text: 'opted-out sentinel', position: 0, is_manual: true },
                    },
                });
                await seedMessage(
                    app.db,
                    update(4, `over-budget sentinel ${'x'.repeat(500)}`, group),
                );
                await app.processUpdate({
                    update_id: 5,
                    message: {
                        ...message(5, 'other topic sentinel', group),
                        message_thread_id: 20,
                        is_topic_message: true,
                    },
                });
                app.faux.setResponses([
                    fauxAssistantMessage([fauxToolCall('codemode', { code })], {
                        stopReason: 'toolUse',
                    }),
                    fauxAssistantMessage([
                        fauxThinking('model reasoning sentinel'),
                        { type: 'text', text: 'final model text sentinel' },
                    ]),
                ]);
                await app.processUpdate({
                    update_id: 6,
                    message: {
                        ...message(6, 'Slusha, can you reply?', { ...group, title: groupTitle }),
                        from: bob,
                        // Ordinary replies can carry a thread ID without belonging to a forum topic.
                        message_thread_id: 40,
                        // Telegram includes the source even when the bot never received it.
                        reply_to_message: {
                            ...message(40, '', group),
                            text: undefined,
                            caption: '🧪 pick or pick this',
                            video: {
                                file_id: 'quoted-video',
                                file_unique_id: 'quoted',
                                width: 320,
                                height: 180,
                                duration: 1,
                            },
                            from: bob,
                            reply_to_message: undefined,
                        },
                        quote: {
                            text: 'pick',
                            position: '🧪 pick or '.length,
                            is_manual: true,
                        },
                    },
                });
                expect(app.sent.at(-1)).toMatchObject({
                    text: 'delivered reply sentinel',
                    options: { reply_parameters: { message_id: 6 } },
                });
                expect(app.sent.at(-1)?.options).not.toHaveProperty('message_thread_id');
                const history = await app.actions.history!({ chatId: group.id, topicId: 0 }, {});
                expect(history).toContain(
                    'Reply context [m40] Bob: 🧪 pick or **pick** this\n[Telegram attachment: video {"durationSeconds":1,"width":320,"height":180}]',
                );
                expect(history).toContain(
                    '[m3] Bob (reply to unavailable message): visible history sentinel',
                );
                expect(history).not.toContain('opted-out sentinel');
            } finally {
                await app.close();
            }
        } finally {
            await tracing.shutdown();
            await collector.stop();
        }

        const wire = exports.join('');
        expect(wire).toContain('visible history sentinel');
        expect(wire).not.toContain('final model text sentinel');
        expect(wire).toContain('delivered reply sentinel');
        expect(wire).not.toContain('opted-out sentinel');
        expect(wire).toContain('system instruction sentinel');
        expect(wire).not.toContain('other topic sentinel');
        expect(wire).not.toContain('over-budget sentinel');

        const spans = exports.flatMap((body) =>
            JSON.parse(body).resourceSpans.flatMap((resource: any) =>
                resource.scopeSpans.flatMap((scope: any) => scope.spans),
            ),
        );
        function field(span: any, name: string): string | undefined {
            return span.attributes.find((item: any) => item.key === `langfuse.observation.${name}`)
                ?.value.stringValue;
        }
        const generations = spans.filter((span: any) => field(span, 'type') === 'generation');
        expect(generations).toHaveLength(1);
        for (const span of spans.filter((span: any) => span.traceId === generations[0].traceId)) {
            const tags = span.attributes.find((item: any) => item.key === 'langfuse.trace.tags');
            expect(tags?.value.arrayValue.values).toEqual([{ stringValue: groupTitle }]);
        }
        const inputs = generations.map((span: any) => JSON.parse(field(span, 'input')!));
        expect(inputs[0]).toContainEqual(
            expect.objectContaining({
                role: 'system',
                content: expect.stringContaining('system instruction sentinel'),
            }),
        );
        expect(inputs[0]).toContainEqual(
            expect.objectContaining({
                role: 'system',
                tools_added: expect.arrayContaining([
                    expect.objectContaining({ name: 'codemode' }),
                ]),
            }),
        );
        expect(inputs[0]).toContainEqual({
            role: 'user',
            content: '[m3] Bob (reply to unavailable message): visible history sentinel',
        });
        expect(inputs[0]).toContainEqual({
            role: 'user',
            content: expect.stringContaining(
                'Reply context [m40] Bob: 🧪 pick or **pick** this\n[Telegram attachment: video {"durationSeconds":1,"width":320,"height":180}]',
            ),
        });
        const delivery = spans.find(
            (span: any) =>
                field(span, 'type') === 'tool' &&
                field(span, 'output')?.includes('delivered reply sentinel'),
        );
        const result = JSON.parse(field(delivery, 'output')!);
        expect(result).toEqual({
            type: 'tool-result',
            toolCallId: expect.any(String),
            toolName: 'send_reply',
            output: 'delivered reply sentinel',
        });
        const codemode = spans.find((span: any) => span.name === 'codemode');
        expect(codemode.traceId).toBe(generations[0].traceId);
        expect(delivery.parentSpanId).toBe(codemode.spanId);
        expect(field(codemode, 'type')).toBe('tool');
        expect(JSON.parse(field(codemode, 'input')!)).toEqual({ code });
        const toolCallId = result.toolCallId.replace(/\/c1$/, '');
        expect(JSON.parse(field(codemode, 'output')!)).toEqual({
            toolCallId,
            status: 'ok',
            calls: [{ id: 1, name: 'send_reply', status: 'ok' }],
            output: expect.stringContaining('raw codemode result sentinel'),
        });
        expect(result.toolCallId).toEndWith('/c1');
        expect(delivery.traceId).toBe(generations[0].traceId);
        expect(JSON.parse(field(generations[0], 'output')!)).toMatchObject([
            {
                role: 'assistant',
                tool_calls: [
                    {
                        id: toolCallId,
                        function: { name: 'codemode', arguments: JSON.stringify({ code }) },
                    },
                ],
            },
        ]);
    },
);

test.skipIf(!databaseUrl)('replying with /trace in a DM edits the pending reply', async () => {
    const traceId = 'a'.repeat(32);
    const url = `https://langfuse.example/traces/${traceId}`;
    let lookups = 0;
    const app = await appFixture({}, undefined, {
        telemetry: undefined,
        async lookupTrace(id) {
            expect(id).toBe(traceId);
            return ++lookups === 1 ? { status: 'pending' } : { status: 'ready', url };
        },
    });

    try {
        await app.settings.setOption({ scope: 'chat', chatId: privateChat.id }, 'locale', 'en');
        await recordReplyTraces(app.db, privateChat.id, [1000], traceId);

        await app.processUpdate({
            update_id: 1,
            message: {
                ...message(1, '/trace'),
                reply_to_message: {
                    ...message(1000, 'bot reply'),
                    reply_to_message: undefined,
                    from: { id: 99, is_bot: true, first_name: 'Slusha' },
                },
            },
        });
        expect(app.sent).toHaveLength(1);
        expect(app.sent[0]).toMatchObject({
            chatId: privateChat.id,
            text: 'Waiting for Langfuse to receive the trace…',
            options: {
                reply_parameters: { message_id: 1 },
                protect_content: true,
                link_preview_options: { is_disabled: true },
            },
        });
        expect(app.sent[0]?.options).not.toHaveProperty('ephemeral_message_parameters');

        expect(app.edited).toEqual([
            {
                chat_id: privateChat.id,
                message_id: 1001,
                text: url,
                link_preview_options: { is_disabled: true },
            },
        ]);
        expect(app.editedEphemeral).toHaveLength(0);
    } finally {
        await app.close();
    }
});

test.skipIf(!databaseUrl)(
    'replying with /trace sends only the bot admin an ephemeral exact trace',
    async () => {
        const requests: string[] = [];
        let projectRequests = 0;
        const observations: {
            traceId: string | null;
            type: string | null;
            at: number;
        }[] = [];
        const collector = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            async fetch(request) {
                const url = new URL(request.url);
                if (url.pathname === '/api/public/projects') {
                    projectRequests++;
                    expect(
                        request.headers.get('authorization') === `Basic ${btoa('test:secret')}`,
                    ).toBe(true);
                    return Response.json({ data: [{ id: 'project-id' }] });
                }
                if (request.method === 'GET' && url.pathname === '/api/public/v2/observations') {
                    expect(url.searchParams.get('fields')).toBe('core');
                    expect(url.searchParams.get('limit')).toBe('1');
                    const traceId = url.searchParams.get('traceId');
                    const type = url.searchParams.get('type');
                    expect(traceId).toBeTruthy();
                    const failure = traceId === (observations[0]?.traceId ?? traceId);
                    const seen = observations.some(
                        (item) => item.traceId === traceId && item.type === null,
                    );
                    observations.push({ traceId, type, at: Date.now() });
                    // The failed trace is indexed later and has no generation available.
                    const available = failure ? type === null && seen : type === 'GENERATION';
                    const id = failure ? 'failure-span' : 'reply-generation';
                    return Response.json({ data: available ? [{ traceId, id }] : [] });
                }
                requests.push(await readTraceBody(request));
                return Response.json({});
            },
        });
        const tracing = startTelemetry({
            LANGFUSE_BASE_URL: collector.url.origin,
            LANGFUSE_PUBLIC_KEY: 'test',
            LANGFUSE_SECRET_KEY: 'secret',
        });
        function traceCommand(
            id: number,
            replyId: number,
            from: User = user,
            forum = false,
        ): Update {
            const chat = forum ? { ...group, is_forum: true as const } : group;
            return {
                update_id: id,
                message: {
                    ...message(0, '/trace@slusha_bot', chat),
                    ephemeral_message_id: id,
                    message_thread_id: 7,
                    is_topic_message: forum ? true : undefined,
                    from,
                    reply_to_message: {
                        ...message(replyId, 'bot reply', chat),
                        message_thread_id: 7,
                        is_topic_message: forum ? true : undefined,
                        reply_to_message: undefined,
                        from: { id: 99, is_bot: true, first_name: 'Slusha' },
                    },
                },
            };
        }
        const links: string[] = [];

        try {
            const app = await appFixture({}, undefined, tracing);
            try {
                await app.settings.setOption({ scope: 'chat', chatId: group.id }, 'locale', 'en');
                app.faux.setResponses([
                    fauxAssistantMessage(
                        [
                            fauxCodemodeCall('send_reply', {
                                targetRef: 'm1',
                                text: 'reply to inspect',
                            }),
                        ],
                        { stopReason: 'toolUse' },
                    ),
                    fauxAssistantMessage('done'),
                    fauxAssistantMessage('', {
                        stopReason: 'error',
                        errorMessage: 'model failure',
                    }),
                ]);
                for (const id of [1, 2]) {
                    await app.processUpdate(update(id, `Slusha, request ${id}`, group));
                }
                expect(app.sent.map((item) => item.text)).toEqual([
                    'reply to inspect',
                    'Could not generate a reply. Please try again.',
                ]);

                await app.reopen();
                await app.processUpdate(traceCommand(3, 1001, { ...user, id: 43 }));
                expect(app.sent).toHaveLength(2);
                expect(projectRequests).toBe(0);

                // Request in reverse order so the successful reply cannot resolve to the newest run.
                await app.processUpdate(traceCommand(4, 1002));
                const deadline = Date.now() + 5000;
                while (!app.editedEphemeral.length) {
                    if (Date.now() > deadline) throw new Error('Timed out waiting for trace edit');
                    await Bun.sleep(25);
                }
                await app.processUpdate(traceCommand(5, 1001, user, true));
                const replies = app.sent.slice(2);
                expect(replies).toHaveLength(2);
                for (const [index, reply] of replies.entries()) {
                    expect(reply).toMatchObject({
                        chatId: group.id,
                        options: {
                            ephemeral_message_parameters: { receiver_user_id: user.id },
                            reply_parameters: { ephemeral_message_id: 4 + index },
                            link_preview_options: { is_disabled: true },
                            protect_content: true,
                        },
                    });
                }
                expect(replies[0]?.options).not.toHaveProperty('message_thread_id');
                expect(replies[1]?.options).toHaveProperty('message_thread_id', 7);
                expect(replies[0]?.text).toBe('Waiting for Langfuse to receive the trace…');
                expect(app.editedEphemeral).toHaveLength(1);
                expect(app.editedEphemeral[0]).toMatchObject({
                    chat_id: group.id,
                    receiver_user_id: user.id,
                    ephemeral_message_id: 2003,
                    text: expect.any(String),
                });
                links.push(app.editedEphemeral[0]!.text, replies[1]!.text);
                expect(observations.slice(0, 5).map(({ type }) => type)).toEqual([
                    'GENERATION',
                    null,
                    'GENERATION',
                    null,
                    'GENERATION',
                ]);
                expect(observations[2]!.traceId).toBe(observations[0]!.traceId);
                expect(observations[2]!.at - observations[0]!.at).toBeGreaterThanOrEqual(900);

                for (const code of [400, 403]) {
                    app.telegram.sendError = {
                        code,
                        description:
                            code === 400
                                ? 'Bad Request: send prohibited'
                                : 'Forbidden: send prohibited',
                    };
                    const count = app.sent.length;
                    await app.processUpdate(traceCommand(code, 1001));
                    expect(app.sent).toHaveLength(count + 1);
                    expect(app.sent.at(-1)).toMatchObject({
                        chatId: group.id,
                        options: {
                            ephemeral_message_parameters: { receiver_user_id: user.id },
                            reply_parameters: { ephemeral_message_id: code },
                            link_preview_options: { is_disabled: true },
                            protect_content: true,
                        },
                    });
                }
                const storedEvents = await app.db.select().from(events);
                for (const id of [3, 4, 5, 400, 403]) {
                    expect(storedEvents.map((event) => event.updateId)).not.toContain(id);
                }
            } finally {
                await app.close();
            }
        } finally {
            await tracing.shutdown();
            await collector.stop();
        }

        type TraceSpan = {
            name: string;
            traceId: string;
            attributes: { key: string; value: { stringValue?: string } }[];
        };
        const spans: TraceSpan[] = requests.flatMap((body) =>
            JSON.parse(body).resourceSpans.flatMap((resource: any) =>
                resource.scopeSpans.flatMap((scope: any) => scope.spans),
            ),
        );
        const success = spans.find(
            (span) =>
                span.name === 'pi.ai.request' &&
                JSON.stringify(span.attributes).includes('Slusha, request 1'),
        );
        const failure = spans.find(
            (span) =>
                span.name === 'pi.ai.request' &&
                span.attributes.some(
                    (attribute) =>
                        attribute.key === 'stop' && attribute.value.stringValue === 'error',
                ),
        );
        if (!success || !failure) throw new Error('Missing generation trace');
        expect(
            spans.some(
                (span) =>
                    span.name === 'pi.durable.phase' &&
                    JSON.stringify(span.attributes).includes('Slusha, request 1'),
            ),
        ).toBe(false);
        expect(failure.traceId).not.toBe(success.traceId);
        const tracesUrl = `${collector.url.origin}/project/project-id/traces`;
        expect(links).toEqual([
            `${tracesUrl}/${failure.traceId}`,
            `${tracesUrl}/${success.traceId}?observation=reply-generation`,
        ]);
        expect(projectRequests).toBe(1);
    },
);

test.skipIf(!databaseUrl)(
    'reply generation applies supported reasoning and clears it for incompatible settings',
    async () => {
        await withApp(async ({ faux, settings, processUpdate }) => {
            const levels: unknown[] = [];
            faux.setResponses(
                [1, 2].map(() => (_context, options) => {
                    levels.push(options?.reasoning);
                    return fauxAssistantMessage([]);
                }),
            );
            const target = { scope: 'user', userId: user.id } as const;
            await settings.setOption(target, 'ai.reasoningLevel', 'high');
            await processUpdate(update(1, 'hello'));
            await settings.setOption(target, 'ai.reasoningLevel', 'low');
            await processUpdate(update(2, 'another question'));
            expect(levels).toEqual(['high', undefined]);
        });
    },
);

test.skipIf(!databaseUrl)(
    'content filter retries once before sending a localized notice',
    async () => {
        await withApp(async ({ faux, sent, processUpdate }) => {
            await processUpdate(update(1, '/language ru'));
            sent.length = 0;
            function filtered() {
                return fauxAssistantMessage('', {
                    stopReason: 'error',
                    errorMessage: 'Provider finish_reason: content_filter',
                });
            }
            faux.setResponses([filtered(), filtered()]);
            await processUpdate(update(2, 'hello'));
            expect(faux.state.callCount).toBe(2);
            expect(sent.map((item) => item.text)).toEqual([
                'фильтры не дают мне тебе ответить… 1984',
            ]);
        });
    },
);

test.skipIf(!databaseUrl)(
    'model errors distinguish training denial from unrelated failures',
    async () => {
        await withApp(async ({ faux, sent, processUpdate }) => {
            await processUpdate(update(1, '/language en'));
            sent.length = 0;
            const denial =
                'opencode-go API error (400): {"type":"invalid_request_error","message":"This OpenCode Go model trains on request data. Turn on \\"Allow paid endpoints that train on request data\\" at https://opencode.ai/console/private/settings/privacy#training to use it."}';
            faux.setResponses([
                fauxAssistantMessage('', { stopReason: 'error', errorMessage: denial }),
            ]);
            await processUpdate(update(2, 'hello'));
            expect(sent.map((item) => item.text)).toEqual([
                'OpenCode Go blocked this model because it trains on request data. Choose a model not marked as training in settings.',
            ]);
            expect(faux.state.callCount).toBe(1);

            faux.setResponses([
                fauxAssistantMessage('', {
                    stopReason: 'error',
                    errorMessage: 'unrelated failure',
                }),
            ]);
            await processUpdate(update(3, 'try again'));
            expect(sent.map((item) => item.text)).toEqual([
                'OpenCode Go blocked this model because it trains on request data. Choose a model not marked as training in settings.',
                'Could not generate a reply. Please try again.',
            ]);
        });
    },
);

test.skipIf(!databaseUrl)(
    'delivery rights persist across handler restart and ingestion progresses through denied and restored sends',
    async () => {
        await withApp(async ({ db, faux, sent, deleted, telegram, reopen, processUpdate }) => {
            telegram.sendError = {
                code: 400,
                description: 'Bad Request: not enough rights to send text messages to the chat',
            };
            faux.setResponses([
                fauxAssistantMessage(
                    [
                        fauxCodemodeCall('send_reply', {
                            targetRef: 'm1',
                            text: 'first reply',
                        }),
                    ],
                    { stopReason: 'toolUse' },
                ),
                fauxAssistantMessage('done'),
            ]);

            const batches: Update[][] = [[update(1, 'slusha first', group)]];
            const ingestion = createIngestion({
                db,
                processUpdate,
                api: {
                    async getUpdates(_options, signal) {
                        while (!batches.length && !signal?.aborted) await Bun.sleep(10);
                        return batches.shift() ?? [];
                    },
                },
            });
            async function done(id: number) {
                const deadline = Date.now() + 8000;
                while (
                    !(await db.select().from(updates).where(eq(updates.id, id)))[0] ||
                    (await db.select().from(updates).where(eq(updates.id, id)))[0]?.status !==
                        'done'
                ) {
                    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${id}`);
                    await Bun.sleep(10);
                }
            }
            try {
                await ingestion.start();
                await done(1);
                expect((await db.select().from(chats))[0]?.sendBlocked).toBe(true);
                const calls = faux.state.callCount;
                const sendAttempts = sent.length;
                await reopen();
                telegram.sendError = {
                    code: 403,
                    description: 'Forbidden: bot was blocked by the user',
                };
                batches.push([
                    {
                        update_id: 2,
                        message: {
                            ...message(2, 'slusha again', group),
                            is_topic_message: true,
                            message_thread_id: 7,
                        },
                    },
                ]);
                await done(2);
                expect(faux.state.callCount).toBe(calls);
                expect(sent).toHaveLength(sendAttempts);
                telegram.sendError = undefined;
                faux.setResponses([fauxAssistantMessage([])]);
                const bot = { id: 99, first_name: 'Slusha', is_bot: true };
                batches.push([
                    {
                        update_id: 3,
                        my_chat_member: {
                            chat: group,
                            date: Math.floor(Date.now() / 1000),
                            from: user,
                            old_chat_member: { status: 'left', user: bot },
                            new_chat_member: { status: 'member', user: bot },
                        },
                    },
                    {
                        update_id: 4,
                        message: {
                            ...message(3, 'slusha restored', group),
                            is_topic_message: true,
                            message_thread_id: 7,
                        },
                    },
                ]);
                await done(4);
                expect(faux.state.callCount).toBe(calls + 1);
                expect((await db.select().from(chats))[0]?.sendBlocked).toBe(false);
                expect(deleted).toHaveLength(0);
                expect((await db.select().from(events)).map((row) => row.updateId)).toEqual([
                    1, 2, 3, 4,
                ]);
            } finally {
                await ingestion.stop();
            }
        });
    },
);

test.skipIf(!databaseUrl)(
    'authorization failures do not block subsequent chat updates or mark send rights lost',
    async () => {
        await withApp(async ({ db, telegram, processUpdate }) => {
            telegram.memberError = {
                code: 400,
                description: 'Bad Request: chat not found',
            };
            const other = { id: 43, is_bot: false, first_name: 'Bob' } as const;
            await processUpdate({
                update_id: 1,
                message: { ...message(1, '/language en', group), from: other },
            });
            await processUpdate(update(2, '/budget', group));
            expect((await db.select().from(events)).map((row) => row.updateId)).toEqual([1, 2]);
            expect((await db.select().from(chats))[0]?.sendBlocked).toBe(false);
        });
    },
);

test.skipIf(!databaseUrl)(
    'transient command send failures remain retryable after the event is persisted',
    async () => {
        await withApp(async ({ db, telegram, processUpdate }) => {
            telegram.sendError = { code: 429, description: 'Too Many Requests' };
            await expect(processUpdate(update(1, '/budget'))).rejects.toThrow('Too Many Requests');
            expect(await db.select().from(events).where(eq(events.updateId, 1))).toHaveLength(1);
            expect((await db.select().from(chats))[0]?.sendBlocked).toBe(false);
            telegram.sendError = undefined;
            await processUpdate(update(1, '/budget'));
            expect(await db.select().from(events).where(eq(events.updateId, 1))).toHaveLength(1);
        });
    },
);

test.skipIf(!databaseUrl)(
    'Telegram voice notes use visible context and charge the requester only once',
    async () => {
        const files = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch(request) {
                const id = new URL(request.url).pathname.split('/').at(-1);
                return id === 'missing'
                    ? new Response(null, { status: 500 })
                    : new Response(`OggS${id}`);
            },
        });
        const calls: Parameters<Transcribe>[0][] = [];
        const audioModels = ['speech'];
        const app = await appFixture({}, undefined, undefined, undefined, undefined, {
            telegramApiRoot: files.url.origin,
            audioModels,
            async transcribe(input) {
                calls.push(input);
                return `heard ${Buffer.from(input.audio.data, 'base64').toString()}`;
            },
        });
        function note(id: number, chat: typeof group | typeof privateChat, file = String(id)) {
            return {
                ...message(id, '', chat),
                text: undefined,
                reply_to_message: undefined,
                voice: { file_id: file, file_unique_id: file, duration: 1 },
            };
        }
        try {
            const { db, settings, faux, telegram, processUpdate } = app;
            await settings.setOption({ scope: 'global' }, 'ai.transcriptionModel', 'speech');
            app.imageModels.clear();
            faux.getModel().input = ['text'];
            telegram.files = [];
            const contexts: string[] = [];
            faux.setResponses(
                Array.from({ length: 6 }, () => (input) => {
                    contexts.push(JSON.stringify(input.messages));
                    return fauxAssistantMessage([]);
                }),
            );
            for (let id = 1; id <= 6; id++)
                await seedMessage(db, { update_id: id, message: note(id, privateChat) });
            await processUpdate({ update_id: 7, message: note(7, privateChat) });
            expect(telegram.files).toEqual(['7', '6', '5', '4', '3']);
            expect(contexts[0]).toContain('heard OggS7');
            expect(contexts[0]).toContain('heard OggS3');
            expect(contexts[0]).not.toContain('audio/ogg');
            await processUpdate({
                update_id: 8,
                message: { ...message(8, 'repeat'), reply_to_message: note(7, privateChat) },
            });
            expect(calls).toHaveLength(5);
            expect(contexts[1]?.match(/heard OggS7/g)).toHaveLength(2);

            const author = { ...user, id: 43 };
            const hidden = { ...note(9, group), from: author };
            await db.insert(events).values({
                chatId: group.id,
                messageId: 9,
                kind: 'message',
                payload: hidden,
                optedOut: true,
                occurredAt: new Date(),
            });
            await seedMessage(db, {
                update_id: 10,
                message: { ...note(10, group), from: author, reply_to_message: hidden },
            });
            await processUpdate({
                update_id: 11,
                message: {
                    ...message(11, '@slusha_bot summarize', group),
                    reply_to_message: { ...note(7, group), from: author },
                },
            });
            expect(telegram.files?.slice(5)).toEqual(['7', '10']);
            expect(calls.slice(5)).toEqual(
                ['7', '10'].map((id) => ({
                    model: 'speech',
                    userId: user.id,
                    chatId: group.id,
                    audio: {
                        mimeType: 'audio/ogg',
                        data: Buffer.from(`OggS${id}`).toString('base64'),
                    },
                })),
            );
            expect(contexts[2]).toContain('heard OggS10');
            expect(contexts[2]).toContain('heard OggS7');
            await processUpdate({ update_id: 12, message: note(12, privateChat, 'missing') });
            expect(contexts[3]).toContain('voice m12 unavailable');

            audioModels.push('test');
            await processUpdate({ update_id: 13, message: note(13, privateChat) });
            expect(contexts[4]).toContain('audio/ogg');
            const raw = Buffer.from('OggS13').toString('base64');
            expect(contexts[4]).toContain(raw);

            audioModels.pop();
            app.imageModels.add('test');
            faux.getModel().input = ['text', 'image'];
            await processUpdate(update(14, 'continue'));
            expect(contexts[5]).toContain('continue');
            expect(contexts[5]).not.toContain('audio/ogg');
            expect(contexts[5]).not.toContain(raw);
            expect(calls).toHaveLength(7);
        } finally {
            await files.stop(true);
            await app.close();
        }
    },
);

test.skipIf(!databaseUrl)(
    'Telegram previews reach the image-capable model with their original media type',
    async () => {
        function media(format: 'mjpeg' | 'webm' | 'webp') {
            const result = Bun.spawnSync([
                'ffmpeg',
                '-v',
                'error',
                '-f',
                'lavfi',
                '-i',
                `color=red:s=${format === 'mjpeg' ? '1280x1260' : '1200x800'}:d=0.1`,
                '-frames:v',
                '1',
                '-f',
                format === 'webm' ? 'webm' : 'image2pipe',
                '-c:v',
                format === 'webm' ? 'libvpx' : format === 'webp' ? 'libwebp' : 'mjpeg',
                'pipe:1',
            ]);
            expect(result.exitCode).toBe(0);
            expect(result.stdout.length).toBeGreaterThan(100);
            return result.stdout;
        }

        const image = media('mjpeg');
        const video = media('webm');
        const emoji = media('webp');
        expect([...image.subarray(0, 2)]).toEqual([0xff, 0xd8]);
        expect([...video.subarray(0, 4)]).toEqual([0x1a, 0x45, 0xdf, 0xa3]);
        expect(Buffer.from(emoji.subarray(8, 12)).toString()).toBe('WEBP');

        const originalFetch = globalThis.fetch;
        globalThis.fetch = Object.assign(
            async (input: RequestInfo | URL) => {
                const url = input instanceof Request ? input.url : input.toString();
                const bytes = url.endsWith('/video')
                    ? video
                    : url.endsWith('/emoji')
                      ? emoji
                      : image;
                return new Response(Uint8Array.from(bytes));
            },
            { preconnect: originalFetch.preconnect },
        );
        try {
            const oldPhoto = {
                ...message(40, '', privateChat, 1),
                text: undefined,
                caption: 'old screenshot',
                photo: [{ file_id: 'image', file_unique_id: 'y', width: 1280, height: 1260 }],
                reply_to_message: undefined,
            };
            const cases: {
                message: Partial<NonNullable<Update['message']>>;
                protectedReply?: boolean;
                file?: string;
                kind?: string;
                lookup?: boolean;
                text?: string;
                textModel?: boolean;
            }[] = [
                {
                    message: {
                        photo: [
                            { file_id: 'small', file_unique_id: 's', width: 90, height: 89 },
                            { file_id: 'thumb', file_unique_id: 'm', width: 320, height: 315 },
                            { file_id: 'medium', file_unique_id: 'x', width: 800, height: 787 },
                            { file_id: 'image', file_unique_id: 'y', width: 1280, height: 1260 },
                        ],
                    },
                    file: 'image',
                    kind: 'photo',
                },
                {
                    message: { text: 'Read this', reply_to_message: oldPhoto },
                    file: 'image',
                    kind: 'photo (m40)',
                    text: 'Reply context [m40] Alice: old screenshot',
                },
                {
                    message: { text: 'Read this', reply_to_message: oldPhoto },
                    protectedReply: true,
                },
                {
                    message: { text: 'Read this', reply_to_message: oldPhoto },
                    textModel: true,
                    text: 'Reply context [m40] Alice: old screenshot',
                },
                {
                    message: {
                        document: {
                            file_id: 'image',
                            file_unique_id: 'unique',
                            mime_type: 'image/jpeg',
                        },
                    },
                    file: 'image',
                    kind: 'image file',
                },
                {
                    message: {
                        text: 'look',
                        document: {
                            file_id: 'image',
                            file_unique_id: 'unique',
                            mime_type: 'image/jpeg',
                        },
                    },
                    textModel: true,
                },
                {
                    message: {
                        video: {
                            file_id: 'video',
                            file_unique_id: 'unique',
                            width: 1200,
                            height: 800,
                            duration: 1,
                        },
                    },
                    file: 'video',
                    kind: 'video',
                },
                {
                    message: {
                        document: {
                            file_id: 'other',
                            file_unique_id: 'unique',
                            mime_type: 'application/pdf',
                        },
                    },
                },
                {
                    message: {
                        sticker: {
                            file_id: 'emoji',
                            file_unique_id: 'sticker',
                            type: 'regular',
                            width: 512,
                            height: 512,
                            is_animated: false,
                            is_video: false,
                        },
                    },
                    file: 'emoji',
                    kind: 'sticker',
                },
                {
                    message: {
                        sticker: {
                            file_id: 'animation',
                            file_unique_id: 'sticker',
                            type: 'regular',
                            width: 512,
                            height: 512,
                            is_animated: true,
                            is_video: false,
                            thumbnail: {
                                file_id: 'image',
                                file_unique_id: 'thumbnail',
                                width: 128,
                                height: 128,
                            },
                        },
                    },
                    file: 'image',
                    kind: 'animated sticker',
                },
                {
                    message: {
                        document: {
                            file_id: 'other',
                            file_unique_id: 'unique',
                            mime_type: 'application/pdf',
                            thumbnail: {
                                file_id: 'image',
                                file_unique_id: 'thumbnail',
                                width: 128,
                                height: 128,
                            },
                        },
                    },
                    file: 'image',
                    kind: 'document thumbnail',
                },
                {
                    message: {
                        text: ' ✨ ',
                        entities: [
                            {
                                type: 'custom_emoji',
                                offset: 1,
                                length: 1,
                                custom_emoji_id: 'custom',
                            },
                        ],
                    },
                    file: 'emoji',
                    kind: 'custom emoji',
                    lookup: true,
                },
                {
                    message: {
                        text: 'hello ✨',
                        entities: [
                            {
                                type: 'custom_emoji',
                                offset: 6,
                                length: 1,
                                custom_emoji_id: 'custom',
                            },
                        ],
                    },
                    text: 'hello ✨',
                },
            ];
            for (const scenario of cases) {
                await withApp(async ({ db, faux, processUpdate, telegram, imageModels }) => {
                    if (scenario.textModel) imageModels.clear();
                    if (scenario.protectedReply) {
                        await db.insert(events).values({
                            chatId: privateChat.id,
                            messageId: oldPhoto.message_id,
                            kind: 'message',
                            payload: oldPhoto,
                            optedOut: true,
                            occurredAt: new Date(1000),
                        });
                    }
                    telegram.files = [];
                    telegram.customEmojiRequests = [];

                    let context = '';
                    faux.setResponses([
                        (input) => {
                            context = JSON.stringify(input.messages);
                            return fauxAssistantMessage('done');
                        },
                    ]);
                    await processUpdate({
                        update_id: 1,
                        message: { ...message(1, ''), ...scenario.message },
                    });

                    expect(telegram.files).toEqual(scenario.file ? [scenario.file] : []);
                    expect(telegram.customEmojiRequests).toEqual(
                        scenario.lookup ? [['custom']] : [],
                    );
                    if (scenario.text) expect(context).toContain(scenario.text);
                    if (scenario.protectedReply) expect(context).not.toContain('old screenshot');
                    const preview = context.match(
                        /"data":"([^"]+)","mimeType":"image\/(png|jpeg)"/,
                    );
                    if (!scenario.file) {
                        expect(preview).toBeNull();
                        expect(context).not.toContain('Telegram previews');
                        return;
                    }
                    expect(context).toContain(
                        `[Telegram previews (still images, in order): ${scenario.kind}]`,
                    );
                    expect(preview).not.toBeNull();
                    const bytes = Buffer.from(preview![1]!, 'base64');
                    if (
                        scenario.file === 'video' ||
                        scenario.kind?.startsWith('photo') ||
                        scenario.kind === 'animated sticker' ||
                        scenario.kind === 'document thumbnail'
                    ) {
                        expect(preview![2]).toBe('jpeg');
                        expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xd8]);
                        if (scenario.file === 'image') expect(bytes).toEqual(Buffer.from(image));
                    } else {
                        expect(preview![2]).toBe('png');
                        expect([...bytes.subarray(0, 8)]).toEqual([
                            137, 80, 78, 71, 13, 10, 26, 10,
                        ]);
                        expect(
                            Math.max(bytes.readUInt32BE(16), bytes.readUInt32BE(20)),
                        ).toBeLessThanOrEqual(768);
                    }
                });
            }
        } finally {
            globalThis.fetch = originalFetch;
        }
    },
);

test.skipIf(!databaseUrl)(
    'queued private messages produce one reply with the entire batch',
    async () => {
        await withApp(async ({ db, faux, sent, ingest, flushReply }) => {
            let context = '';
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage(
                        [
                            fauxCodemodeCall('send_reply', {
                                targetRef: 'm2',
                                text: 'both received',
                            }),
                        ],
                        { stopReason: 'toolUse' },
                    );
                },
                fauxAssistantMessage('done'),
            ]);

            let polled = false;
            const ingestion = createIngestion({
                db,
                processUpdate: ingest,
                api: {
                    async getUpdates(_options, signal) {
                        if (!polled) {
                            polled = true;
                            return [update(1, 'first message'), update(2, 'second message')];
                        }
                        await new Promise<void>((resolve) =>
                            signal?.addEventListener('abort', () => resolve(), {
                                once: true,
                            }),
                        );
                        return [];
                    },
                },
            });
            try {
                await ingestion.start();
                const deadline = Date.now() + 5000;
                while (
                    (await db.select().from(updates).where(eq(updates.status, 'done'))).length !== 2
                ) {
                    if (Date.now() > deadline) throw new Error('Timed out waiting for the batch');
                    await Bun.sleep(10);
                }

                expect(faux.state.callCount).toBe(0);
                await flushReply(2);
                expect(context).toContain('first message');
                expect(context).toContain('second message');
                expect(faux.state.callCount).toBe(1);
                expect(sent.map((reply) => reply.text)).toEqual(['both received']);
            } finally {
                await ingestion.stop();
            }
        });
    },
);

test.skipIf(!databaseUrl)(
    'opted-out events remain stored but never enter context after opt-in',
    async () => {
        await withApp(async ({ db, faux, processUpdate }) => {
            await processUpdate(update(1, '/optout'));
            await processUpdate(update(2, 'private opted-out text'));
            await processUpdate(update(3, '/optin'));
            let context = '';
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage([]);
                },
            ]);
            await processUpdate(update(4, 'after opt-in'));
            expect(faux.state.callCount).toBe(1);
            expect(context).toContain('after opt-in');
            expect(context).not.toContain('private opted-out text');
            const [excluded] = await db.select().from(events).where(eq(events.updateId, 2));
            expect(excluded?.optedOut).toBe(true);
            expect(JSON.stringify(excluded?.payload)).toContain('private opted-out text');
        });
    },
);

test.skipIf(!databaseUrl)(
    '/forget resets agent context without deleting persisted events',
    async () => {
        await withApp(async ({ db, faux, processUpdate, sessions }) => {
            faux.setResponses([fauxAssistantMessage([])]);
            await processUpdate(update(1, 'before reset marker'));
            await processUpdate(update(2, '/forget'));
            const [reset] = await db.select().from(conversations);
            expect(await sessions.checkpoint({ chatId: 42, topicId: 0 })).toEqual({
                generation: reset!.generation,
                eventId: reset!.contextEventId,
            });
            let context = '';
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage([]);
                },
            ]);
            await processUpdate(update(3, 'after reset marker'));
            expect(context).toContain('after reset marker');
            expect(context).not.toContain('before reset marker');
            const rows = await db.select().from(events);
            expect(rows.map((row) => row.updateId)).toEqual([1, 2, 3]);
            expect(JSON.stringify(rows[0]?.payload)).toContain('before reset marker');
        });
    },
);

test.skipIf(!databaseUrl)(
    'a reset interrupted after the durable session change is safely retried',
    async () => {
        await withApp(async ({ db, faux, sessions, processUpdate }) => {
            faux.setResponses([fauxAssistantMessage('done')]);
            await processUpdate(update(1, 'before interrupted reset'));
            const reset = sessions.reset.bind(sessions);
            sessions.reset = async (key) => {
                await reset(key);
                throw new Error('interrupted reset');
            };
            await expect(processUpdate(update(2, '/forget'))).rejects.toThrow('interrupted reset');
            expect((await db.select().from(conversations))[0]?.pendingReset).not.toBeNull();
            sessions.reset = reset;
            await processUpdate(update(2, '/forget'));
            expect((await db.select().from(conversations))[0]?.pendingReset).toBeNull();
            let context = '';
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate(update(3, 'after interrupted reset'));
            expect(context).not.toContain('before interrupted reset');
            expect(context).toContain('after interrupted reset');
        });
    },
);

test.skipIf(!databaseUrl)(
    'character selection updates the live prompt and rejects non-admin group changes',
    async () => {
        await withApp(async ({ faux, sent, processUpdate }) => {
            await processUpdate(update(1000, '/character'));
            expect(sent.at(-1)?.text).toContain('Персонаж:');
            expect(JSON.stringify(sent.at(-1)?.options)).toContain(
                'switch_inline_query_current_chat',
            );

            await processUpdate(update(1, '/character search stargazer'));
            expect(sent.at(-1)?.text).toContain('12: Mira');

            await processUpdate(update(2, '/character set 12'));
            expect(sent.at(-1)?.text).toContain('Mira');

            let customContext = '';
            faux.setResponses([
                (input) => {
                    customContext = JSON.stringify(input);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate(update(3, 'hello'));
            expect(customContext).toContain('A curious stargazer');
            expect(customContext).toContain('Mira');

            await processUpdate({
                update_id: 4,
                message: {
                    ...message(4, '/character default', group),
                    from: { id: 43, is_bot: false, first_name: 'Bob' },
                },
            });
            expect(sent.at(-1)?.text).toContain('администратор');

            await processUpdate(update(5, '/character default'));
            let defaultContext = '';
            faux.setResponses([
                (input) => {
                    defaultContext = JSON.stringify(input);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate(update(6, 'hello again'));
            expect(defaultContext).toContain('Слюша');
            expect(defaultContext).toContain('hello');
        });
    },
);

test.skipIf(!databaseUrl)('generated character names trigger group replies', async () => {
    await withApp(async ({ faux, settings, processUpdate }) => {
        await settings.setOption({ scope: 'chat', chatId: -100 }, 'randomReplyProbability', 0);
        await settings.setOption({ scope: 'chat', chatId: -100 }, 'names', []);
        await processUpdate(update(100, '/character set 12', group));
        const count = faux.state.callCount;
        faux.setResponses([fauxAssistantMessage([])]);
        await processUpdate(update(101, 'Привет, Мира!', group));
        expect(faux.state.callCount).toBe(count + 1);
    });
});

test.skipIf(!databaseUrl)(
    'reply triggers and prompt settings apply global and chat overrides',
    async () => {
        await withApp(async ({ faux, settings, processUpdate }) => {
            await settings.setOption({ scope: 'global' }, 'randomReplyProbability', 0);
            await settings.setOption({ scope: 'global' }, 'names', ['globalname']);
            await settings.setOption({ scope: 'chat', chatId: group.id }, 'names', ['roomname']);
            await processUpdate(update(1, 'globalname', group));
            expect(faux.state.callCount).toBe(0);
            await processUpdate(update(2, '/language en', group));
            await processUpdate(update(3, '/hatemode', group));
            let prompt = '';
            faux.setResponses([
                (input) => {
                    prompt = JSON.stringify(input);
                    return fauxAssistantMessage([]);
                },
            ]);
            await processUpdate(update(4, 'roomname hello', group));
            expect(faux.state.callCount).toBe(1);
            expect(prompt).toContain('preferred chat language is en');
            expect(prompt).toContain('real hater in this chat');
        });
    },
);

test.skipIf(!databaseUrl)('only Slusha admins can toggle the shell tool', async () => {
    await withApp(async ({ faux, processUpdate, sent, settings }) => {
        const bob = { id: 43, is_bot: false, first_name: 'Bob' };
        await processUpdate({
            update_id: 5,
            message: {
                ...message(1, '/shell off', {
                    id: bob.id,
                    type: 'private',
                    first_name: 'Bob',
                }),
                from: bob,
            },
        });
        expect((await settings.resolve(bob.id, bob.id)).shellEnabled).toBe(true);
        expect(sent.at(-1)?.text).toContain('администраторы Слюши');

        await processUpdate(update(1, '/shell off'));
        let offered: string[] = [];
        let codemode = '';
        function inspectTools({ messages }: { messages: readonly Message[] }) {
            offered = getCurrentTools(messages).map((tool) => tool.name);
            codemode = getCurrentSystemMessage(messages)?.sections?.codemode ?? '';
            return fauxAssistantMessage('done');
        }
        faux.setResponses([inspectTools]);
        await processUpdate(update(2, 'hello'));
        expect(offered).toEqual(['codemode']);
        expect(codemode).not.toMatch(/\bshell\b/);
        await processUpdate(update(3, '/shell on'));
        faux.setResponses([inspectTools]);
        await processUpdate(update(4, 'hello again'));
        expect(offered).toEqual(['codemode']);
        expect(codemode).toMatch(/\bshell\b/);
    });
});

test.skipIf(!databaseUrl)(
    'usage is charged to user and chat and an exhausted user cannot generate',
    async () => {
        await withApp(
            async ({ db, faux, sent, processUpdate }) => {
                faux.setResponses([fauxAssistantMessage([fauxThinking('thinking with tokens')])]);
                await processUpdate(update(1, 'slusha first', group));
                const rows = await db.select().from(usage);
                expect(rows).toHaveLength(2);
                const userRow = rows.find((row) => row.accountType === 'user');
                const chatRow = rows.find((row) => row.accountType === 'chat');
                expect(userRow?.accountId).toBe(42);
                expect(chatRow?.accountId).toBe(-100);
                expect(
                    userRow!.inputTokens + userRow!.outputTokens + userRow!.cacheReadTokens,
                ).toBeGreaterThan(0);
                expect([
                    chatRow?.inputTokens,
                    chatRow?.outputTokens,
                    chatRow?.cacheReadTokens,
                ]).toEqual([userRow?.inputTokens, userRow?.outputTokens, userRow?.cacheReadTokens]);
                await processUpdate(update(2, 'slusha blocked', group));
                expect(faux.state.callCount).toBe(1);
                expect(sent.at(-1)?.text).toContain('/budget');
                expect(await db.select().from(events).where(eq(events.updateId, 2))).toHaveLength(
                    1,
                );
                await processUpdate(update(3, '/budget', group));
                expect(sent.at(-1)?.text).toContain('Вы: ▱▱▱▱▱▱▱▱▱▱ 0%');
                expect(sent.at(-1)?.text).toContain('Чат: не ограничен');
            },
            { user: 1 },
        );
    },
);

test.skipIf(!databaseUrl)(
    'replays concise Telegram service and attachment events for text-only models after reopening',
    async () => {
        await withApp(
            async ({ actions, faux, imageModels, processUpdate, reopen, settings, telegram }) => {
                imageModels.clear();
                faux.getModel().input = ['text'];
                await settings.setOption(
                    { scope: 'chat', chatId: group.id },
                    'randomReplyProbability',
                    0,
                );

                const date = Math.floor(Date.now() / 1000);
                const bob = {
                    id: 43,
                    first_name: 'Bob',
                    is_bot: false,
                    language_code: 'internal-marker',
                };
                const key = { chatId: group.id, topicId: 0 };
                function serviceMessage(id: number) {
                    return { message_id: id, date, chat: group, from: user };
                }

                await processUpdate({
                    update_id: 1,
                    message: { ...serviceMessage(1), new_chat_members: [bob] },
                });
                await processUpdate({
                    update_id: 2,
                    message: { ...serviceMessage(2), new_chat_title: 'Project Atlas' },
                });
                await processUpdate({
                    update_id: 3,
                    message: {
                        ...serviceMessage(3),
                        caption: 'Use this instead.',
                        document: {
                            file_name: 'schedule.pdf',
                            mime_type: 'application/pdf',
                            file_size: 17352,
                            file_id: 'download-token',
                            file_unique_id: 'unique-file-token',
                        },
                    },
                });
                const leave = {
                    update_id: 4,
                    message: { ...serviceMessage(4), left_chat_member: bob },
                };
                await processUpdate(leave);
                await processUpdate(leave);
                await processUpdate({
                    update_id: 5,
                    message_reaction_count: {
                        chat: group,
                        date,
                        message_id: 3,
                        reactions: [{ type: { type: 'emoji', emoji: '👍' }, total_count: 2 }],
                    },
                });
                expect(faux.state.callCount).toBe(0);

                await reopen();
                let context: readonly Message[] = [];
                faux.setResponses([
                    (input) => {
                        context = input.messages;
                        return fauxAssistantMessage([]);
                    },
                ]);
                await processUpdate(update(6, '@slusha_bot what happened?', group));

                const input = JSON.stringify(context);
                const doc =
                    '[Telegram attachment: document {"name":"schedule.pdf","mimeType":"application/pdf","sizeBytes":17352}]';
                const history = await actions.history!(key, {});
                for (const summary of [
                    'members joined',
                    'title changed',
                    'Project Atlas',
                    'Use this instead.',
                    'schedule.pdf',
                    '17352',
                    'member left',
                    '👍',
                ]) {
                    expect(input).toContain(summary);
                    expect(history).toContain(summary);
                }
                expect(history.match(/member left/g)).toHaveLength(1);
                expect(history).toContain(doc);
                expect(await actions.history!(key, { query: 'schedule.pdf' })).toContain(doc);
                expect(await actions.history!(key, { query: 'Project Atlas' })).toContain(
                    'title changed',
                );
                for (const field of ['internal-marker', 'unique-file-token', 'download-token']) {
                    expect(input).not.toContain(field);
                    expect(history).not.toContain(field);
                }
                expect(telegram.files ?? []).toHaveLength(0);
            },
        );
    },
);

test.skipIf(!databaseUrl)(
    'old group messages do not generate; edits and reactions enter later context',
    async () => {
        await withApp(async ({ db, faux, processUpdate }) => {
            const old = Math.floor(Date.now() / 1000) - 3600;
            await processUpdate(update(1, 'slusha old message', group, old));
            expect(faux.state.callCount).toBe(0);

            await processUpdate({
                update_id: 2,
                edited_message: {
                    ...message(1, 'edited old message', group, old),
                    edit_date: old,
                },
            });
            await processUpdate({
                update_id: 3,
                edited_message: {
                    ...message(1, 'edited again', group, old),
                    edit_date: old,
                },
            });
            await processUpdate({
                update_id: 4,
                message_reaction: {
                    chat: group,
                    message_id: 1,
                    user,
                    date: old,
                    old_reaction: [],
                    new_reaction: [{ type: 'emoji', emoji: '👍' }],
                },
            });

            let context = '';
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage([]);
                },
            ]);
            await processUpdate(update(5, 'slusha now', group));
            expect(faux.state.callCount).toBe(1);
            expect(context).toContain('slusha old message -> edited old message');
            expect(context).toContain('edited old message -> edited again');
            expect(context).toContain('Reaction changed on m1');
            const rows = await db.select().from(events);
            expect(rows.map((row) => row.kind)).toEqual([
                'message',
                'edit',
                'edit',
                'reaction',
                'message',
            ]);
        });
    },
);

test.skipIf(!databaseUrl)('summarizes reaction bursts without displacing messages', async () => {
    await withApp(async ({ db, faux, processUpdate }) => {
        const date = Math.floor(Date.now() / 1000);
        await seedMessage(db, update(1, 'message before the burst', group));
        const people = ['Diana', 'Dan', 'Jean', 'Alice', 'Bob'];
        const reactions = Array.from({ length: 205 }, (_, i) => {
            const person = i % people.length;
            const actor = { id: 100 + person, first_name: people[person]!, is_bot: false };
            return {
                chatId: group.id,
                messageId: 1,
                userId: actor.id,
                kind: 'reaction',
                payload: {
                    chat: group,
                    message_id: 1,
                    user: actor,
                    date,
                    old_reaction: [],
                    new_reaction: [{ type: 'emoji', emoji: '👍' }],
                },
                occurredAt: new Date(date * 1000),
            };
        });
        await db.insert(events).values(reactions);

        let context = '';
        function capture(input: { messages: readonly Message[] }) {
            context = JSON.stringify(input.messages);
            return fauxAssistantMessage([]);
        }
        faux.setResponses([capture, capture]);
        await processUpdate(update(2, 'slusha hi', group));
        expect(context).toContain('message before the burst');
        expect(context.match(/5 people reacted to messages/g)).toHaveLength(1);
        expect(context).toContain('Bob, Alice, Jean, and 2 others');
        expect(context).not.toContain('Reaction changed on m1');

        // The summary depends on every member of the burst, not only its last event.
        await db.update(events).set({ optedOut: true }).where(eq(events.userId, 103));
        await processUpdate(update(3, 'slusha again', group));
        expect(faux.state.callCount).toBe(2);
        expect(context).not.toContain('people reacted to messages');
    });
});

test.skipIf(!databaseUrl)(
    'rotation reseeds only 40 eligible events and releases opted-in history without replaying tools',
    async () => {
        const app = await appFixture({}, 4096);
        try {
            const { db, faux, sent, processUpdate, actions, sessions } = app;
            faux.setResponses([
                fauxAssistantMessage(
                    [
                        fauxCodemodeCall('send_reply', {
                            targetRef: 'm1',
                            text: 'one side effect',
                        }),
                    ],
                    { stopReason: 'toolUse' },
                ),
                fauxAssistantMessage('done'),
            ]);
            await processUpdate(update(1, 'initial'));
            sessions.shouldRotate = async () => true;
            for (let id = 2; id <= 56; id++) await seedMessage(db, update(id, `buffer-${id}`));
            await processUpdate(update(57, '/optout'));
            await processUpdate(update(58, 'released secret'));
            await processUpdate(update(59, '/optin'));
            const other = { id: 43, is_bot: false, first_name: 'Bob' } as const;
            await processUpdate({
                update_id: 60,
                message: { ...message(60, '/optout'), from: other },
            });
            await processUpdate({
                update_id: 61,
                message: { ...message(61, 'still hidden'), from: other },
            });
            const key = { chatId: 42, topicId: 0 };
            expect(await actions.history!(key, { query: 'released secret' })).toBe('');
            await expect(actions.reply(key, { targetRef: 'm58', text: 'hidden' })).rejects.toThrow(
                'not available',
            );

            let context = '';
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate(update(62, 'trigger rotation'));
            expect(await actions.history!(key, { query: 'released secret' })).toContain(
                'released secret',
            );
            expect(await actions.history!(key, { query: 'still hidden' })).toBe('');
            await expect(actions.reply(key, { targetRef: 'm61', text: 'hidden' })).rejects.toThrow(
                'not available',
            );
            expect(context).toContain('trigger rotation');
            expect(context).toContain('released secret');
            expect(context).not.toContain('still hidden');
            expect(context).not.toContain('buffer-17');
            expect(context).toContain('buffer-18');
            expect(sent.filter((item) => item.text === 'one side effect')).toHaveLength(1);
            const [released] = await db.select().from(events).where(eq(events.updateId, 58));
            const [hidden] = await db.select().from(events).where(eq(events.updateId, 61));
            expect([released?.optedOut, released?.released, hidden?.released]).toEqual([
                true,
                true,
                false,
            ]);
            const [state] = await db.select().from(conversations);
            expect([state?.generation, state?.pendingRotation]).toEqual([1, false]);
        } finally {
            await app.close();
        }
    },
);

test.skipIf(!databaseUrl)(
    'idle rotation uses the last generation across passive messages and restart',
    async () => {
        await withApp(async (app) => {
            const { db, faux, processUpdate, snapshot, sent, settings } = app;
            const originalNow = Date.now;
            let now = originalNow();
            Date.now = () => now;
            try {
                faux.setResponses([
                    fauxAssistantMessage(
                        [
                            fauxCodemodeCall('send_reply', {
                                targetRef: 'm1',
                                text: 'delivered once',
                            }),
                        ],
                        { stopReason: 'toolUse', timestamp: now },
                    ),
                    fauxAssistantMessage('old assistant transcript', { timestamp: now }),
                ]);
                await processUpdate(update(1, 'initial history'));
                now += 30 * 60 * 1000 - 1;
                let context = '';
                faux.setResponses([
                    (input) => {
                        context = JSON.stringify(input.messages);
                        return fauxAssistantMessage('fresh assistant transcript', {
                            timestamp: now,
                        });
                    },
                ]);
                await processUpdate(update(2, 'fresh generation'));
                expect((await db.select().from(conversations))[0]?.generation).toBe(0);
                expect(context).not.toContain('old assistant transcript');
                expect(context).toContain('toolCall');

                now += 30 * 60 * 1000 - 1;
                await seedMessage(db, update(3, 'passive recent history'));
                expect((await db.select().from(conversations))[0]?.generation).toBe(0);
                await snapshot();
                await settings.setOption({ scope: 'global' }, 'ai.historyRebuildEvents', 3);
                now += 1;
                const sessions = app.sessions;
                const run = sessions.run.bind(sessions);
                sessions.run = async (key, input) => {
                    // The old Telegram reply was seeded, but isn't a model generation.
                    expect(await sessions.shouldRotate(key, input.model, 40)).toBe(false);
                    return run(key, input);
                };
                faux.setResponses([
                    (input) => {
                        context = JSON.stringify(input.messages);
                        return fauxAssistantMessage('done', { timestamp: now });
                    },
                ]);
                await processUpdate(update(4, 'after idle'));
                expect((await db.select().from(conversations))[0]?.generation).toBe(1);
                expect(context).not.toContain('initial history');
                expect(context).toContain('fresh generation');
                expect(context).toContain('passive recent history');
                expect(context).toContain('after idle');
                expect(context).not.toContain('old assistant transcript');
                expect(context).not.toContain('fresh assistant transcript');
                expect(context).not.toContain('toolCall');
                expect(sent.filter((item) => item.text === 'delivered once')).toHaveLength(1);
            } finally {
                Date.now = originalNow;
            }
        });
    },
);

test.skipIf(!databaseUrl)(
    'opting out again revokes released history and durable context until another rotation',
    async () => {
        const app = await appFixture({}, 4096);
        try {
            const { db, faux, processUpdate, actions } = app;
            const key = { chatId: 42, topicId: 0 };
            const other = { id: 43, is_bot: false, first_name: 'Bob' } as const;
            faux.setResponses([fauxAssistantMessage('done')]);
            await processUpdate(update(1, 'eligible before opt-out'));
            await processUpdate(update(2, '/optout'));
            await processUpdate(update(3, 'private rotation secret'));
            await processUpdate(update(4, '/optin'));
            app.sessions.shouldRotate = async () => true;
            let context = '';
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate(update(5, 'rotate'));
            expect(context).toContain('private rotation secret');
            app.sessions.shouldRotate = async () => false;
            await processUpdate(update(6, '/optout'));
            expect(await actions.history!(key, { query: 'private rotation secret' })).toBe('');
            await expect(actions.reply(key, { targetRef: 'm3', text: 'hidden' })).rejects.toThrow(
                'not available',
            );

            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate({
                update_id: 7,
                message: { ...message(7, 'another user'), from: other },
            });
            expect(context).not.toContain('private rotation secret');
            expect(context).toContain('eligible before opt-out');
            await processUpdate(update(8, '/optin'));
            await app.snapshot();
            // Reopening replaces the sessions object, including its rotation stub.
            app.sessions.shouldRotate = async () => false;
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate({
                update_id: 9,
                message: { ...message(9, 'after reopening'), from: other },
            });
            expect(context).not.toContain('private rotation secret');
            expect(await actions.history!(key, { query: 'private rotation secret' })).toBe('');
            app.sessions.shouldRotate = async () => true;
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate({
                update_id: 10,
                message: { ...message(10, 'rotate again'), from: other },
            });
            expect(context).toContain('private rotation secret');
            expect(await actions.history!(key, { query: 'private rotation secret' })).toContain(
                'private rotation secret',
            );
            const [secret] = await db.select().from(events).where(eq(events.updateId, 3));
            expect(JSON.stringify(secret?.payload)).toContain('private rotation secret');
        } finally {
            await app.close();
        }
    },
);

test.skipIf(!databaseUrl)(
    'restored session reapplies opt-out redaction before inference',
    async () => {
        const app = await appFixture({}, 4096);
        try {
            const { faux, processUpdate } = app;
            faux.setResponses([fauxAssistantMessage('done')]);
            await processUpdate(update(1, 'visible before opt-out'));
            await processUpdate(update(2, '/optout'));
            await processUpdate(update(3, 'restored private secret'));
            await processUpdate(update(4, '/optin'));
            app.sessions.shouldRotate = async () => true;
            faux.setResponses([fauxAssistantMessage('done')]);
            await processUpdate(update(5, 'rotate'));
            await app.snapshot();
            await processUpdate(update(6, '/optout'));
            await app.restore();
            const bob = { id: 43, is_bot: false, first_name: 'Bob' } as const;
            let context = '';
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate({
                update_id: 7,
                message: { ...message(7, 'another user'), from: bob },
            });
            expect(context).toContain('visible before opt-out');
            expect(context).not.toContain('restored private secret');
        } finally {
            await app.close();
        }
    },
);

test.skipIf(!databaseUrl)(
    'opting out removes released content and edit-before text across topics',
    async () => {
        const app = await appFixture({}, 4096);
        try {
            const { actions, faux, processUpdate, sessions } = app;
            const bob = { id: 43, is_bot: false, first_name: 'Bob' } as const;
            function topic(id: number, text: string, thread: number): Update {
                return {
                    update_id: id,
                    message: {
                        ...message(id, text, group),
                        is_topic_message: true,
                        message_thread_id: thread,
                    },
                };
            }
            faux.setResponses([fauxAssistantMessage('done'), fauxAssistantMessage('done')]);
            await processUpdate(topic(1, 'slusha topic one visible', 1));
            await processUpdate(topic(2, 'slusha topic two visible', 2));
            await processUpdate(topic(3, '/optout', 1));
            await processUpdate(topic(4, 'topic one secret', 1));
            await processUpdate(topic(5, 'topic two secret', 2));
            await processUpdate(topic(6, '/optin', 1));

            sessions.shouldRotate = async () => true;
            faux.setResponses([fauxAssistantMessage('done'), fauxAssistantMessage('done')]);
            await processUpdate(topic(7, 'slusha rotate one', 1));
            await processUpdate(topic(8, 'slusha rotate two', 2));
            sessions.shouldRotate = async () => false;
            await processUpdate({
                update_id: 9,
                edited_message: {
                    ...message(5, 'public edit', group),
                    is_topic_message: true,
                    message_thread_id: 2,
                    edit_date: Math.floor(Date.now() / 1000),
                },
            });
            let context = '';
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate(topic(10, 'slusha show edit', 2));
            expect(context).toContain('topic two secret');

            await processUpdate(topic(11, '/optout', 1));
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate({
                update_id: 12,
                message: {
                    ...message(12, 'slusha hi', group),
                    from: bob,
                    is_topic_message: true,
                    message_thread_id: 2,
                },
            });
            expect(context).not.toContain('topic two secret');
            expect(context).toContain('topic two visible');
            expect(
                await actions.history!(
                    { chatId: group.id, topicId: 2 },
                    { query: 'topic two secret' },
                ),
            ).toBe('');
            expect(
                await actions.history!(
                    { chatId: group.id, topicId: 1 },
                    { query: 'topic one secret' },
                ),
            ).toBe('');
        } finally {
            await app.close();
        }
    },
);

test.skipIf(!databaseUrl)(
    'rotation bounds its seed by the selected model context budget',
    async () => {
        const app = await appFixture({}, 1000);
        try {
            const { faux, sessions, processUpdate } = app;
            faux.setResponses([fauxAssistantMessage('done')]);
            await processUpdate(update(1, 'small seed'));
            sessions.shouldRotate = async () => true;
            await seedMessage(app.db, update(2, `huge-seed-${'x'.repeat(1000)}`));
            let context = '';
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate(update(3, 'rotate'));
            expect(context).toContain('small seed');
            expect(context).not.toContain('huge-seed-');
        } finally {
            await app.close();
        }
    },
);

test.skipIf(!databaseUrl)('history searches past the most recent 100 events', async () => {
    await withApp(async ({ actions, db }) => {
        await seedMessage(db, update(1, 'older unique record'));
        for (let id = 2; id <= 105; id++) await seedMessage(db, update(id, `message ${id}`));
        expect(
            await actions.history!({ chatId: 42, topicId: 0 }, { query: 'older unique record' }),
        ).toContain('older unique record');
    });
});

test.skipIf(!databaseUrl)(
    'interrupted seed is reset and retried with a fresh namespace',
    async () => {
        const app = await appFixture({}, 4096);
        try {
            const { db, faux, sessions, processUpdate } = app;
            faux.setResponses([fauxAssistantMessage('done')]);
            await processUpdate(update(1, 'first seed'));
            sessions.shouldRotate = async () => true;
            await seedMessage(db, update(2, 'second seed'));
            const append = sessions.append.bind(sessions);
            let count = 0;
            sessions!.append = async (key, event) => {
                if (++count === 2) throw new Error('interrupted seed');
                return append(key, event);
            };
            await expect(processUpdate(update(3, 'trigger'))).rejects.toThrow('interrupted seed');
            expect((await db.select().from(conversations))[0]?.pendingRotation).toBe(true);
            sessions!.append = append;
            let context = '';
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate(update(3, 'trigger'));
            expect(context).toContain('first seed');
            expect(context).toContain('second seed');
            expect(context).toContain('trigger');
            expect((await db.select().from(conversations))[0]?.pendingRotation).toBe(false);
        } finally {
            await app.close();
        }
    },
);

test.skipIf(!databaseUrl)(
    'rotation uses the configured context threshold and restores recent history after forget',
    async () => {
        const app = await appFixture({}, 20_000);
        try {
            const { db, faux, processUpdate, actions, settings, sessions } = app;
            function topic(id: number, text: string, topicId: number): Update {
                return {
                    update_id: id,
                    message: {
                        ...message(id, text, group),
                        is_topic_message: true,
                        message_thread_id: topicId,
                    },
                };
            }
            faux.setResponses([fauxAssistantMessage('ok')]);
            await processUpdate(topic(1, 'slusha old boundary', 1));
            await processUpdate(topic(2, '/forget', 1));
            faux.setResponses([fauxAssistantMessage('ok')]);
            await processUpdate(topic(3, 'slusha small', 1));
            faux.setResponses([fauxAssistantMessage('x'.repeat(8000))]);
            await processUpdate(topic(4, 'slusha grow', 1));
            expect(
                (await db.select().from(conversations).where(eq(conversations.topicId, 1)))[0]
                    ?.generation,
            ).toBe(1);

            expect(await sessions.shouldRotate({ chatId: group.id, topicId: 1 }, 'test', 40)).toBe(
                false,
            );
            await settings.setOption({ scope: 'global' }, 'ai.contextRotationPercent', 10);
            await seedMessage(db, topic(5, 'other topic secret', 2));
            let context = '';
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage('ok');
                },
            ]);
            await processUpdate(topic(6, 'slusha rotate', 1));
            expect(
                (await db.select().from(conversations).where(eq(conversations.topicId, 1)))[0]
                    ?.generation,
            ).toBe(2);
            expect(context).toContain('slusha small');
            expect(context).toContain('slusha grow');
            expect(context).toContain('old boundary');
            expect(context).not.toContain('other topic secret');
            await actions.shell(
                { chatId: group.id, topicId: 1 },
                { command: 'echo hello > ~/file' },
            );
            expect(await db.select().from(workspaces)).toHaveLength(1);
            await processUpdate(topic(7, '/lobotomy confirm', 1));
            expect(await db.select().from(workspaces)).toHaveLength(0);
            let otherContext = '';
            faux.setResponses([
                (input) => {
                    otherContext = JSON.stringify(input.messages);
                    return fauxAssistantMessage('ok');
                },
            ]);
            await processUpdate(topic(8, 'slusha continue', 2));
            expect(otherContext).toContain('other topic secret');
        } finally {
            await app.close();
        }
    },
);

test.skipIf(!databaseUrl)(
    'restored durable session catches up committed user and bot context without replaying tools',
    async () => {
        await withApp(async ({ db, faux, sent, processUpdate, snapshot, restore }) => {
            faux.setResponses([
                fauxAssistantMessage(
                    [
                        fauxCodemodeCall('send_reply', {
                            targetRef: 'm1',
                            text: 'baseline reply',
                        }),
                    ],
                    { stopReason: 'toolUse' },
                ),
                fauxAssistantMessage('done'),
            ]);
            await processUpdate(update(1, 'snapshot baseline'));
            await snapshot();

            faux.setResponses([
                fauxAssistantMessage(
                    [
                        fauxCodemodeCall('send_reply', {
                            targetRef: 'm2',
                            text: 'durable bot reply',
                        }),
                    ],
                    { stopReason: 'toolUse' },
                ),
                fauxAssistantMessage('done'),
                fauxAssistantMessage('done'),
            ]);
            await processUpdate(update(2, 'missing user text'));
            await processUpdate(update(3, 'later committed input'));
            const before = await db.select().from(usage);
            const beforeChat = before.find((row) => row.accountType === 'chat')!;
            const beforeTotal =
                beforeChat.inputTokens + beforeChat.outputTokens + beforeChat.cacheReadTokens;
            await restore();
            let context = '';
            let transcript = '';
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    transcript = JSON.stringify(
                        input.messages.flatMap((message) =>
                            message.role === 'user' ||
                            message.role === 'assistant' ||
                            message.role === 'toolResult'
                                ? typeof message.content === 'string'
                                    ? [message.content]
                                    : message.content
                                          .filter((part) => part.type === 'text')
                                          .map((part) => part.text)
                                : [],
                        ),
                    );
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate({
                update_id: 4,
                message: {
                    ...message(4, 'new input'),
                    from: { id: 43, is_bot: false, first_name: 'Bob' },
                },
            });
            const rows = await db.select().from(usage);
            const bob = rows.find((row) => row.accountType === 'user' && row.accountId === 43)!;
            const chat = rows.find((row) => row.accountType === 'chat')!;
            const bobTotal = bob.inputTokens + bob.outputTokens + bob.cacheReadTokens;
            expect(bobTotal).toBeGreaterThan(0);
            expect(chat.inputTokens + chat.outputTokens + chat.cacheReadTokens - beforeTotal).toBe(
                bobTotal,
            );
            expect(context).toContain('baseline reply');
            expect(transcript).not.toContain('[m1001] Slusha: baseline reply');
            expect(transcript.match(/missing user text/g)).toHaveLength(1);
            expect(transcript).not.toContain('[m1002] Slusha: durable bot reply');
            expect(transcript.match(/later committed input/g)).toHaveLength(1);
            expect(sent.filter((reply) => reply.text === 'durable bot reply')).toHaveLength(1);
        });
    },
);

test.skipIf(!databaseUrl)(
    'restoring a pre-forget generation rebuilds and marks a new generation',
    async () => {
        await withApp(async ({ db, faux, processUpdate, snapshot, restore }) => {
            faux.setResponses([fauxAssistantMessage('done')]);
            await processUpdate(update(1, 'old generation text'));
            await snapshot();
            await processUpdate(update(2, '/forget'));
            const [forgotten] = await db.select().from(conversations);
            expect(forgotten?.generation).toBe(1);
            await restore();
            let context = '';
            faux.setResponses([
                (input) => {
                    context = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate(update(3, 'after old snapshot'));
            expect(context).toContain('old generation text');
            expect(context).toContain('after old snapshot');
            const [current] = await db.select().from(conversations);
            expect(current?.generation).toBe(2);
            expect(current?.pendingRotation).toBe(false);
        });
    },
);

test.skipIf(!databaseUrl)('linked channel comments inherit the stored parent scope', async () => {
    await withApp(async ({ actions, db }) => {
        const root = {
            ...message(300, 'missing channel post', group),
            is_automatic_forward: true as const,
            reply_to_message: undefined,
        };
        const direct = { ...message(301, 'direct comment', group), reply_to_message: root };
        const nested = {
            ...message(302, 'nested comment', group),
            message_thread_id: 300,
            reply_to_message: { ...direct, reply_to_message: undefined },
        };

        async function send(item: NonNullable<Update['message']>) {
            await seedMessage(db, { update_id: item.message_id, message: item });
        }

        await send(direct);
        await send(nested);
        await send({
            ...message(303, 'no thread comment', group),
            reply_to_message: { ...nested, reply_to_message: undefined },
        });

        await send(message(310, 'ordinary parent', group));
        await send({
            ...message(311, 'ordinary reply', group),
            message_thread_id: 310,
            reply_to_message: {
                ...message(310, 'ordinary parent', group),
                reply_to_message: undefined,
            },
        });
        const forum = {
            ...message(320, 'forum parent', group),
            is_topic_message: true as const,
            message_thread_id: 320,
            reply_to_message: undefined,
        };
        await send(forum);
        await send({ ...message(321, 'not a forum comment', group), reply_to_message: forum });
        await send({
            ...message(322, 'mismatched thread', group),
            message_thread_id: 999,
            reply_to_message: { ...direct, reply_to_message: undefined },
        });
        const otherChat = { ...group, id: -200 };
        await send({
            ...message(323, 'cross chat reply', otherChat),
            reply_to_message: { ...direct, reply_to_message: undefined },
        });
        await send({ ...message(324, 'cross chat forward', otherChat), reply_to_message: root });

        await db.update(events).set({ optedOut: true }).where(eq(events.messageId, 301));
        await send({
            ...message(325, 'hidden parent comment', group),
            reply_to_message: { ...direct, reply_to_message: undefined },
        });
        await db.insert(events).values({
            chatId: group.id,
            topicId: 300,
            messageId: 330,
            kind: 'bot_message',
            payload: message(330, 'bot parent', group),
            occurredAt: new Date(),
        });
        await send({
            ...message(331, 'bot parent comment', group),
            reply_to_message: { ...message(330, 'bot parent', group), reply_to_message: undefined },
        });
        await send({ ...message(340, 'received channel post', group), is_automatic_forward: true });
        await send({
            ...message(341, 'explicit root wins', group),
            message_thread_id: 340,
            reply_to_message: { ...direct, reply_to_message: undefined },
        });

        const rows = await db
            .select({ messageId: events.messageId, topicId: events.topicId })
            .from(events)
            .where(eq(events.kind, 'message'));
        expect(Object.fromEntries(rows.map((row) => [row.messageId, row.topicId]))).toEqual({
            301: 300,
            302: 300,
            303: 300,
            310: 0,
            311: 0,
            320: 320,
            321: 0,
            322: 0,
            323: 0,
            324: 0,
            325: 300,
            331: 300,
            340: 340,
            341: 340,
        });
        const comments = await actions.history!({ chatId: group.id, topicId: 300 }, {});
        const main = await actions.history!({ chatId: group.id, topicId: 0 }, {});
        expect(comments).toContain('nested comment');
        expect(comments).toContain('no thread comment');
        expect(comments).not.toContain('ordinary reply');
        expect(main).toContain('ordinary reply');
        expect(main).not.toContain('nested comment');
    });
});

test.skipIf(!databaseUrl)(
    'group metadata is fetched as a regular member and cached independently of the prompt',
    async () => {
        await withApp(async ({ db, faux, processUpdate, reopen, telegram }) => {
            const discussion = {
                ...group,
                title: 'Release discussion',
                username: 'releases_chat',
                is_forum: true as const,
            };
            const channel = { id: -200, type: 'channel', title: 'Release announcements' } as const;
            const fullInfo = {
                accent_color_id: 0,
                max_reaction_count: 1,
                accepted_gift_types: {
                    unlimited_gifts: false,
                    limited_gifts: false,
                    unique_gifts: false,
                    premium_subscription: false,
                    gifts_from_channels: false,
                },
            };
            const pinnedAuthor = { ...user, id: 43 };
            const requested: number[] = [];
            let channelAccessible = true;
            telegram.chatInfo = (id) => {
                requested.push(id);
                if (id === discussion.id)
                    return {
                        ...discussion,
                        ...fullInfo,
                        description: 'Release feedback and questions',
                        invite_link: 'https://t.me/+PrivateInvite',
                        linked_chat_id: channel.id,
                        permissions: { can_send_messages: true, can_send_photos: false },
                        slow_mode_delay: 30,
                        photo: {
                            small_file_id: 'DoNotExposeFileId',
                            small_file_unique_id: 'SmallUnique',
                            big_file_id: 'BigId',
                            big_file_unique_id: 'BigUnique',
                        },
                        pinned_message: {
                            ...message(90, 'Check the release notes before posting', discussion),
                            from: pinnedAuthor,
                        },
                    };
                if (id === channel.id && channelAccessible)
                    return {
                        ...channel,
                        ...fullInfo,
                        username: 'release_announcements',
                        description: 'Official project updates',
                    };
            };
            const bot = { id: 99, is_bot: true, first_name: 'Slusha' };
            await processUpdate({
                update_id: 100,
                my_chat_member: {
                    chat: discussion,
                    from: user,
                    date: Math.floor(Date.now() / 1000),
                    old_chat_member: { status: 'left', user: bot },
                    new_chat_member: { status: 'member', user: bot },
                },
            });
            expect(requested).toEqual([discussion.id, channel.id]);

            async function replyPrompt(
                id: number,
                chat: Parameters<typeof message>[2] = discussion,
            ) {
                let prompt = '';
                faux.setResponses([
                    ({ messages }) => {
                        prompt = getCurrentSystemPrompt(messages);
                        return fauxAssistantMessage('done');
                    },
                ]);
                await processUpdate({ update_id: id, message: message(id, 'slusha hi', chat) });
                return prompt;
            }
            const prompt = await replyPrompt(101);
            expect(prompt).toContain('Release discussion');
            expect(prompt).toContain('@releases_chat');
            expect(prompt).toContain('Release feedback and questions');
            expect(prompt).toContain('Check the release notes before posting');
            expect(prompt).toContain('"type":"supergroup"');
            expect(prompt).toContain('"is_forum":true');
            expect(prompt).toContain('"can_send_photos":false');
            expect(prompt).toContain('"has_photo":true');
            expect(prompt).toContain('"slow_mode_seconds":30');
            expect(prompt).toContain('Release announcements');
            expect(prompt).toContain('@release_announcements');
            expect(prompt).toContain('Official project updates');
            expect(prompt).not.toContain('PrivateInvite');
            expect(prompt).not.toContain('DoNotExposeFileId');
            await reopen();
            expect(await replyPrompt(102)).toBe(prompt);
            expect(requested).toEqual([discussion.id, channel.id]);

            async function expire() {
                await db
                    .update(chats)
                    .set({ telegramContextCheckedAt: new Date(0) })
                    .where(eq(chats.id, discussion.id));
            }
            await expire();
            expect(await replyPrompt(103)).toBe(prompt);
            expect(requested).toEqual([discussion.id, channel.id, discussion.id, channel.id]);
            channelAccessible = false;
            await expire();
            const limited = await replyPrompt(104);
            expect(limited).toContain('Release feedback and questions');
            expect(limited).toContain(String(channel.id));
            expect(limited).not.toContain('Official project updates');
            expect(await replyPrompt(105)).toBe(limited);
            expect(requested).toEqual([
                discussion.id,
                channel.id,
                discussion.id,
                channel.id,
                discussion.id,
                channel.id,
            ]);

            const existing = { ...discussion, id: -300, title: 'Existing group' };
            const basic = await replyPrompt(106, existing);
            expect(basic).toContain('Existing group');
            expect(basic).not.toContain('Release feedback and questions');
            expect(await replyPrompt(107, existing)).toBe(basic);
            expect(requested.filter((id) => id === existing.id)).toHaveLength(1);

            await db.insert(optOuts).values({ chatId: discussion.id, userId: pinnedAuthor.id });
            const redacted = await replyPrompt(108);
            expect(redacted).toContain('"pinned_message":{"id":90');
            expect(redacted).not.toContain('Check the release notes before posting');
            expect(requested.filter((id) => id === discussion.id)).toHaveLength(3);
        });
    },
);

test.skipIf(!databaseUrl)(
    'prompt settings follow chat context, character selection and start',
    async () => {
        await withApp(async ({ settings, processUpdate, faux, sent }) => {
            const target = { scope: 'global' } as const;
            await settings.apply(target, [
                { key: 'ai.prompt', value: 'default character prompt' },
                { key: 'ai.prePrompt', value: 'preamble' },
                { key: 'ai.privateChatPromptAddition', value: 'private guidance' },
                { key: 'ai.groupChatPromptAddition', value: 'group guidance' },
                { key: 'ai.commentsPromptAddition', value: 'comment guidance' },
                { key: 'ai.hateModePrompt', value: 'hate guidance' },
                { key: 'ai.finalPrompt', value: 'final guidance' },
                { key: 'startMessage', value: 'custom greeting' },
            ]);

            await processUpdate({ update_id: 100, message: message(100, '/start') });
            expect(sent.at(-1)?.text).toBe('custom greeting');
            let prompt = '';
            faux.setResponses([
                (input) => {
                    prompt = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate({ update_id: 101, message: message(101, 'hello') });
            expect(prompt).toContain('default character prompt');
            expect(prompt).toContain('private guidance');
            expect(prompt).not.toContain('group guidance');
            expect(prompt).not.toContain('comment guidance');

            await settings.setOption({ scope: 'chat', chatId: group.id }, 'hateMode', true);
            await processUpdate({
                update_id: 102,
                message: {
                    ...message(102, 'channel post', group),
                    is_automatic_forward: true,
                    from: { ...user, is_bot: true },
                },
            });
            let commentSystemPrompt = '';
            function captureCommentPrompt({ messages }: { messages: readonly Message[] }) {
                prompt = JSON.stringify(messages);
                commentSystemPrompt = getCurrentSystemPrompt(messages);
                return fauxAssistantMessage(
                    [fauxCodemodeCall('send_reply', { text: 'discussion reply' })],
                    { stopReason: 'toolUse' },
                );
            }
            faux.setResponses([captureCommentPrompt, captureCommentPrompt]);
            for (const id of [103, 104]) {
                await processUpdate({
                    update_id: id,
                    message: {
                        ...message(id, 'slusha hi', group),
                        message_thread_id: 102,
                    },
                });
                expect(commentSystemPrompt).toContain('comment guidance');
                expect(prompt.split('comment guidance')).toHaveLength(2);
                expect(prompt).toContain('[Telegram comment thread]');
            }
            expect(prompt).toContain('group guidance');
            expect(prompt).toContain('hate guidance');
            expect(prompt).not.toContain('private guidance');
            expect(prompt).toContain('channel post');
            expect(sent.at(-1)).toMatchObject({
                chatId: group.id,
                text: 'discussion reply',
                options: { reply_parameters: { message_id: 102 } },
            });

            await processUpdate({
                update_id: 105,
                message: message(105, '/character set 12', group),
            });
            faux.setResponses([
                (input) => {
                    prompt = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate({
                update_id: 106,
                message: message(106, 'slusha hi', group),
            });
            expect(prompt).toContain('A curious stargazer');
            expect(prompt).not.toContain('default character prompt');
            expect(prompt).not.toContain('comment guidance');
        });
    },
);

test.skipIf(!databaseUrl)('advertises js-exec only when the chat can use it', async () => {
    await withApp(async ({ actions, settings, processUpdate, faux }) => {
        const chat = { scope: 'chat', chatId: privateChat.id } as const;
        async function promptFor(messageId: number) {
            let prompt: string | undefined;
            faux.setResponses([
                ({ messages }) => {
                    prompt = getCurrentSystemPrompt(messages);
                    return fauxAssistantMessage('');
                },
            ]);
            await processUpdate({ update_id: messageId, message: message(messageId, 'hello') });
            expect(prompt).toBeDefined();
            return prompt;
        }

        expect(await promptFor(100)).not.toContain('js-exec');

        await settings.setOption(chat, 'javascriptEnabled', true);
        const enabled = await promptFor(101);
        expect(enabled).toContain("js-exec -c '<code>'");
        expect(enabled).toContain('parsing or transforming JSON');
        expect(enabled).toContain('use codemode directly');
        const key = { chatId: privateChat.id, topicId: 0 };
        const command = "js-exec -c 'console.log(21 * 2)'";
        expect(await actions.shell(key, { command })).toContain('42');
        await settings.setOption(chat, 'shellEnabled', false);
        expect(await promptFor(102)).not.toContain('js-exec');
        await expect(actions.shell(key, { command })).rejects.toThrow('Shell is disabled');
    });
});

test.skipIf(!databaseUrl)(
    'splits formatted replies longer than 4096 chars and treats permanent 400 send errors as non-retryable',
    async () => {
        await withApp(async ({ db, faux, sent, telegram, processUpdate }) => {
            const longReply = `**${'a'.repeat(3000)}\n${'b'.repeat(3000)}**`;
            faux.setResponses([
                fauxAssistantMessage(
                    [
                        fauxCodemodeCall('send_reply', {
                            targetRef: 'm1',
                            text: longReply,
                        }),
                    ],
                    { stopReason: 'toolUse' },
                ),
                fauxAssistantMessage('done'),
            ]);
            await processUpdate({
                update_id: 1,
                message: {
                    ...message(1, 'slusha long', group),
                    is_topic_message: true,
                    message_thread_id: 7,
                },
            });
            expect(sent).toHaveLength(2);
            expect(sent[0]).toEqual({
                chatId: group.id,
                text: 'a'.repeat(3000),
                options: {
                    reply_parameters: { message_id: 1 },
                    message_thread_id: 7,
                    link_preview_options: { is_disabled: true },
                    entities: [{ type: 'bold', offset: 0, length: 3000 }],
                },
            });
            expect(sent[1]).toEqual({
                chatId: group.id,
                text: 'b'.repeat(3000),
                options: {
                    message_thread_id: 7,
                    link_preview_options: { is_disabled: true },
                    entities: [{ type: 'bold', offset: 0, length: 3000 }],
                },
            });
            const botEvents = (await db.select().from(events)).filter(
                (row) => row.kind === 'bot_message',
            );
            expect(botEvents).toHaveLength(2);

            let context: Message[] = [];
            faux.setResponses([
                (input) => {
                    context = input.messages;
                    return fauxAssistantMessage([]);
                },
            ]);
            await processUpdate({
                update_id: 2,
                message: {
                    ...message(2, 'slusha what did you just send?', group),
                    is_topic_message: true,
                    message_thread_id: 7,
                },
            });
            expect(JSON.stringify(context)).toContain(longReply.slice(2, 100));
            expect(context.at(-1)).toMatchObject({
                role: 'user',
                content: [
                    {
                        type: 'text',
                        text: expect.stringContaining('slusha what did you just send?'),
                    },
                ],
            });
            expect(JSON.stringify(context)).not.toContain('[m1001] Slusha:');
            expect(JSON.stringify(context)).not.toContain('[m1002] Slusha:');
            expect(sent).toHaveLength(2);

            telegram.sendError = {
                code: 400,
                description: 'Bad Request: message thread not found',
            };
            await processUpdate(update(3, '/budget', group));
            expect((await db.select().from(chats))[0]?.sendBlocked).toBe(false);
        });
    },
);

test.skipIf(!databaseUrl)(
    'sends typing indicators, serves /help, and switches UI responses with /language',
    async () => {
        await withApp(async ({ faux, sent, chatActions, processUpdate }) => {
            await processUpdate(update(1, '/help', group));
            expect(sent.at(-1)?.text).toContain('Команды:');

            await processUpdate(update(2, '/language en', group));
            expect(sent.at(-1)?.text).toBe('Language: en');

            await processUpdate(update(3, '/help', group));
            expect(sent.at(-1)?.text).toContain('Commands:');

            faux.setResponses([fauxAssistantMessage('done')]);
            await processUpdate({
                update_id: 4,
                message: {
                    ...message(4, 'slusha think', group),
                    is_topic_message: true,
                    message_thread_id: 7,
                },
            });
            expect(chatActions).toContainEqual({
                chatId: group.id,
                action: 'typing',
                options: { message_thread_id: 7 },
            });
        });
    },
);

test.skipIf(!databaseUrl)(
    'refreshes typing while thinking and cancels it on the first reply, before the turn ends',
    async () => {
        await withApp(async ({ faux, sent, telegram, processUpdate }) => {
            const refreshed = Promise.withResolvers<void>();
            const replied = Promise.withResolvers<void>();
            const finish = Promise.withResolvers<void>();
            const signals: AbortSignal[] = [];

            telegram.onChatAction = (signal) => {
                signals.push(signal);
                if (signals.length === 2) refreshed.resolve();
                return new Promise((_, reject) =>
                    signal.addEventListener('abort', () => reject(signal.reason), {
                        once: true,
                    }),
                );
            };
            faux.setResponses([
                async () => {
                    await refreshed.promise;
                    return fauxAssistantMessage(
                        [
                            fauxCodemodeCall('send_reply', {
                                targetRef: 'm1',
                                text: 'First reply',
                            }),
                        ],
                        { stopReason: 'toolUse' },
                    );
                },
                async () => {
                    replied.resolve();
                    await finish.promise;
                    return fauxAssistantMessage('done');
                },
            ]);

            const turn = processUpdate(update(1, 'think and reply'));
            try {
                await Promise.race([replied.promise, turn]);
                expect(sent.map(({ text }) => text)).toEqual(['First reply']);
                expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
                await Bun.sleep(4100);
                expect(signals).toHaveLength(2);
            } finally {
                refreshed.resolve();
                finish.resolve();
                await turn;
            }
        });
    },
    15_000,
);

test.skipIf(!databaseUrl)(
    'history follows a corroborated reply branch across a much later reply',
    async () => {
        await withApp(async ({ db, actions, faux, processUpdate, reopen }) => {
            const bob = { id: 43, is_bot: false, first_name: 'Bob' };
            const charlie = { id: 44, is_bot: false, first_name: 'Charlie' };
            const now = Math.floor(Date.now() / 1000);
            const first = {
                ...message(1, 'Which database should we use?', group, now - 86_400),
                reply_to_message: undefined,
            };
            const lead = {
                ...message(2, 'Use Postgres.', group, first.date + 4),
                from: bob,
                reply_to_message: first,
            };
            const orphan = {
                ...message(3, 'We need transactional DDL.', group, first.date + 8),
                from: bob,
                reply_to_message: undefined,
            };
            for (const item of [
                first,
                lead,
                orphan,
                {
                    ...message(4, 'Good point about migrations.', group, first.date + 15),
                    reply_to_message: orphan,
                },
                {
                    ...message(5, 'Unrelated branch from the same root.', group, first.date + 20),
                    from: charlie,
                    reply_to_message: first,
                },
                message(6, 'General chat noise.', group, first.date + 30),
                {
                    ...message(7, 'Other forum topic.', group),
                    is_topic_message: true as const,
                    message_thread_id: 700,
                    reply_to_message: orphan,
                },
            ]) {
                await seedMessage(db, { update_id: item.message_id, message: item });
            }
            await reopen();

            let result = '';
            faux.setResponses([
                fauxAssistantMessage([fauxCodemodeCall('history', { branchRef: 'm3' })], {
                    stopReason: 'toolUse',
                }),
                (input) => {
                    const last = input.messages.at(-1);
                    expect(last?.role).toBe('toolResult');
                    result = JSON.stringify(last?.content);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate({
                update_id: 8,
                message: {
                    ...message(8, 'slusha what did we decide here?', group, now),
                    from: charlie,
                    reply_to_message: orphan,
                },
            });
            expect(result).toContain('[m1] Alice: Which database should we use?');
            expect(result).toContain('[m2] Bob (reply to m1): Use Postgres.');
            expect(result).toContain(
                '[m3] Bob: We need transactional DDL. [inferred follow-up to m2]',
            );
            expect(result).toContain('[m4] Alice (reply to m3): Good point about migrations.');
            expect(result).toContain('[m8] Charlie (reply to m3)');
            expect(result).not.toContain('Unrelated branch');
            expect(result).not.toContain('General chat noise');
            expect(result).not.toContain('Other forum topic');

            const key = { chatId: group.id, topicId: 0 };
            const fromLatest = await actions.history!(key, { branchRef: 'm8', limit: 3 });
            expect(fromLatest).toContain('[m2]');
            expect(fromLatest).toContain('[m3]');
            expect(fromLatest).toContain('[m8]');
            expect(fromLatest).not.toContain('[m1] Alice:');
            expect(fromLatest).not.toContain('migrations');
            const forumBranch = await actions.history!(
                { ...key, topicId: 700 },
                { branchRef: 'm7' },
            );
            expect(forumBranch).toContain('Other forum topic');
            expect(forumBranch).not.toContain('We need transactional DDL.');
            await expect(actions.history!(key, { branchRef: 'm7' })).rejects.toThrow(
                'not available',
            );
            await expect(
                actions.history!(key, { branchRef: 'm3', aroundRef: 'm3' }),
            ).rejects.toThrow('branchRef can only be combined with limit');
        });
    },
);

test.skipIf(!databaseUrl)('history does not infer a reply branch from timing alone', async () => {
    await withApp(async ({ actions, db }) => {
        const bob = { id: 43, is_bot: false, first_name: 'Bob' };
        const charlie = { id: 44, is_bot: false, first_name: 'Charlie' };
        const base = Math.floor(Date.now() / 1000) - 3_600;
        const key = { chatId: group.id, topicId: 0 };

        for (const [index, scenario] of [
            'different person',
            'long gap',
            'interleaved discussion',
            'low reply density',
            'confirmation too late',
            'external reply',
            'hidden lead',
            'no confirmation',
        ].entries()) {
            const id = 100 + index * 10;
            const date = base + index * 300;
            const first = {
                ...message(id, 'Earlier discussion', group, date),
                reply_to_message: undefined,
            };
            const lead = {
                ...message(id + 4, 'Leading reply', group, date + 5),
                from: bob,
                reply_to_message: first,
            };
            const orphan = {
                ...message(
                    id + 6,
                    'New unrelated subject',
                    group,
                    date + (scenario === 'long gap' ? 45 : 10),
                ),
                from: bob,
                reply_to_message: undefined,
                external_reply:
                    scenario === 'external reply'
                        ? { origin: { type: 'user' as const, date, sender_user: charlie } }
                        : undefined,
            };
            const items: NonNullable<Update['message']>[] = [first];
            if (scenario === 'low reply density') {
                items.push(
                    { ...message(id + 1, 'Casual chat one', group, date + 1), from: bob },
                    message(id + 2, 'Casual chat two', group, date + 2),
                    { ...message(id + 3, 'Casual chat three', group, date + 3), from: bob },
                );
            }
            items.push(lead);
            if (scenario === 'interleaved discussion') {
                items.push({
                    ...message(id + 5, 'Another person changes subject', group, date + 7),
                    from: charlie,
                });
            }
            items.push(orphan);
            if (scenario !== 'no confirmation') {
                items.push({
                    ...message(
                        id + 7,
                        'Explicit answer to the new subject',
                        group,
                        orphan.date + (scenario === 'confirmation too late' ? 120 : 5),
                    ),
                    from: scenario === 'different person' ? charlie : user,
                    reply_to_message: orphan,
                });
            }
            for (const item of items) {
                await seedMessage(db, { update_id: item.message_id, message: item });
            }
            if (scenario === 'hidden lead') {
                await db
                    .update(events)
                    .set({ optedOut: true })
                    .where(eq(events.messageId, lead.message_id));
                await expect(
                    actions.history!(key, { branchRef: `m${lead.message_id}` }),
                ).rejects.toThrow('not available');
            }
            const result = await actions.history!(key, { branchRef: `m${orphan.message_id}` });
            expect(result).toContain('New unrelated subject');
            if (scenario !== 'no confirmation')
                expect(result).toContain('Explicit answer to the new subject');
            expect(result).not.toContain('Leading reply');
            expect(result).not.toContain('Earlier discussion');
            expect(result).not.toContain('inferred follow-up');
        }
    });
});

test.skipIf(!databaseUrl)(
    'history supports chronological paging, aroundRef context, author/time filters, and privacy boundaries',
    async () => {
        await withApp(async ({ actions, faux, processUpdate }) => {
            const bob = {
                id: 43,
                is_bot: false,
                first_name: 'Bob',
                username: 'bob_dev',
            } as const;
            const charlie = { id: 44, is_bot: false, first_name: 'Charlie' } as const;
            const key = { chatId: group.id, topicId: 0 };
            const base = Math.floor(Date.parse('2026-11-25T10:00:00Z') / 1000);

            await processUpdate({
                update_id: 1,
                message: { ...message(1, 'morning coffee', group, base), from: user },
            });
            await processUpdate({
                update_id: 2,
                message: {
                    ...message(2, 'deploying postgres', group, base + 60),
                    from: bob,
                },
            });
            await processUpdate({
                update_id: 3,
                message: { ...message(3, '/optout', group, base + 90), from: charlie },
            });
            await processUpdate({
                update_id: 4,
                message: {
                    ...message(4, 'charlie private note', group, base + 120),
                    from: charlie,
                },
            });
            await processUpdate({
                update_id: 5,
                message: {
                    ...message(5, 'postgres migration done', group, base + 180),
                    from: bob,
                },
            });
            await processUpdate({
                update_id: 6,
                message: {
                    ...message(6, 'lunch plans', group, base + 240),
                    from: user,
                },
            });
            await processUpdate({
                update_id: 7,
                message: {
                    ...message(7, 'pizza sounds good', group, base + 300),
                    from: bob,
                },
            });

            const recent = await actions.history!(key, { limit: 2 });
            expect(recent).toContain('[m6] Alice: lunch plans');
            expect(recent).toContain('[m7] Bob: pizza sounds good');
            expect(recent).not.toContain('postgres migration done');
            expect(recent).toContain('beforeRef="m6"');

            const older = await actions.history!(key, { beforeRef: 'm6', limit: 2 });
            expect(older).toContain('[m2] Bob: deploying postgres');
            expect(older).toContain('[m5] Bob: postgres migration done');
            expect(older).not.toContain('charlie private note');
            expect(older).not.toContain('lunch plans');

            const forward = await actions.history!(key, { afterRef: 'm2', limit: 2 });
            expect(forward).toContain('[m5] Bob: postgres migration done');
            expect(forward).toContain('[m6] Alice: lunch plans');
            expect(forward).not.toContain('charlie private note');
            expect(forward).toContain('afterRef="m6"');

            const around = await actions.history!(key, { aroundRef: 'm5', limit: 3 });
            expect(around).toContain('[m2] Bob: deploying postgres');
            expect(around).toContain('[m5] Bob: postgres migration done');
            expect(around).toContain('[m6] Alice: lunch plans');
            expect(around).not.toContain('charlie private note');

            const byUsername = await actions.history!(key, { author: '@bob_dev' });
            expect(byUsername).toContain('deploying postgres');
            expect(byUsername).toContain('pizza sounds good');
            expect(byUsername).not.toContain('morning coffee');

            const inWindow = await actions.history!(key, {
                since: '2026-11-25T10:01:00Z',
                until: '2026-11-25T10:03:30Z',
            });
            expect(inWindow).toContain('deploying postgres');
            expect(inWindow).toContain('postgres migration done');
            expect(inWindow).not.toContain('morning coffee');
            expect(inWindow).not.toContain('lunch plans');

            await expect(actions.history!(key, { aroundRef: 'm4' })).rejects.toThrow(
                'not available',
            );
            expect(await actions.history!(key, { beforeRef: 'm4' })).not.toContain('secret');
            await expect(
                actions.history!(key, { aroundRef: 'm5', beforeRef: 'm6' }),
            ).rejects.toThrow('cannot be combined');

            let toolContext = '';
            faux.setResponses([
                fauxAssistantMessage([fauxCodemodeCall('history', { aroundRef: 'm5', limit: 3 })], {
                    stopReason: 'toolUse',
                }),
                (input) => {
                    toolContext = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate({
                update_id: 8,
                message: {
                    ...message(
                        8,
                        'slusha what happened earlier?',
                        group,
                        Math.floor(Date.now() / 1000),
                    ),
                    from: user,
                },
            });
            expect(toolContext).toContain('deploying postgres');
            expect(toolContext).toContain('postgres migration done');
            expect(toolContext).toContain('lunch plans');
            expect(toolContext).not.toContain('charlie private note');
        });
    },
);

test.skipIf(!databaseUrl)(
    'global chat whitelist blocks non-whitelisted chats, preserves admin /start, and preserves topic threads for /character',
    async () => {
        await withApp(async ({ faux, sent, settings, processUpdate }) => {
            // Whitelist enabled with empty list blocks every chat until explicitly added,
            // except /json (anyone) and admin private /start.
            await settings.apply({ scope: 'global' }, [{ key: 'whitelistEnabled', value: true }]);
            faux.setResponses([fauxAssistantMessage('blocked when empty')]);
            await processUpdate(update(1, 'slusha hello while empty', group));
            expect(faux.state.callCount).toBe(0);
            await processUpdate({
                update_id: 10,
                message: {
                    ...message(0, '/json', group),
                    ephemeral_message_id: 10,
                    from: {
                        id: 43,
                        is_bot: false,
                        first_name: 'Bob',
                        username: 'bob_dev',
                    },
                    is_topic_message: true,
                    message_thread_id: 7,
                    reply_to_message: {
                        message_id: 9,
                        date: Math.floor(Date.now() / 1000),
                        chat: group,
                        from: user,
                        text: 'quoted <tag> & text',
                        reply_to_message: undefined,
                    },
                },
            });
            const inspected = sent.at(-1);
            expect(inspected?.options).toMatchObject({
                ephemeral_message_parameters: { receiver_user_id: 43 },
                reply_parameters: { ephemeral_message_id: 10 },
                message_thread_id: 7,
                parse_mode: 'HTML',
            });
            expect(inspected?.text).toContain(`Chat ID: <code>${group.id}</code>`);
            expect(inspected?.text).toContain('Topic ID: <code>7</code>');
            expect(inspected?.text).toContain('User ID: <code>43</code> (@bob_dev)');
            expect(inspected?.text).toContain(`Reply user ID: <code>${user.id}</code> (Alice)`);
            expect(inspected?.text).toContain('<pre><code class="language-json">');
            expect(inspected?.text).toContain('&lt;tag&gt; &amp; text');
            expect(inspected?.text.length).toBeLessThanOrEqual(4096);

            // Whitelist only the group (-100) via global settings (Mini App backend).
            await settings.apply({ scope: 'global' }, [
                { key: 'allowedChatIds', value: [String(group.id)] },
            ]);

            // Non-whitelisted private chat messages produce no LLM calls or replies.
            faux.setResponses([fauxAssistantMessage('should not run')]);
            await processUpdate(update(2, 'hello in blocked private chat', privateChat));
            expect(faux.state.callCount).toBe(0);

            // Admin can still run /start in private chat to open the Mini App.
            await processUpdate(update(3, '/start', privateChat));
            expect(sent.at(-1)?.text).toContain('Слюша');

            // Whitelisted group works normally, and /character stays inside the forum topic.
            faux.setResponses([
                fauxAssistantMessage(
                    [
                        fauxCodemodeCall('send_reply', {
                            targetRef: 'm4',
                            text: 'allowed reply',
                        }),
                    ],
                    { stopReason: 'toolUse' },
                ),
                fauxAssistantMessage('done'),
            ]);
            await processUpdate(update(4, 'slusha hi', group));
            expect(faux.state.callCount).toBe(1);
            expect(sent.some((item) => item.text === 'allowed reply')).toBe(true);

            await processUpdate({
                update_id: 5,
                message: {
                    ...message(5, '/character', group),
                    is_topic_message: true,
                    message_thread_id: 7,
                },
            });
            expect(sent.at(-1)?.options).toMatchObject({ message_thread_id: 7 });

            // Clearing allowedChatIds while whitelistEnabled stays true keeps all chats blocked.
            await settings.apply({ scope: 'global' }, [{ key: 'allowedChatIds', value: [] }]);
            faux.setResponses([fauxAssistantMessage('blocked after empty')]);
            await processUpdate(update(6, 'slusha after remove', group));
            expect(faux.state.callCount).toBe(1);

            // Disabling whitelist allows private chat again.
            await settings.apply({ scope: 'global' }, [{ key: 'whitelistEnabled', value: false }]);
            faux.setResponses([fauxAssistantMessage([])]);
            await processUpdate(update(7, 'now allowed again', privateChat));
            expect(faux.state.callCount).toBe(2);
        });
    },
);

test.skipIf(!databaseUrl)(
    'handles Telegram Business end-to-end with isolated storage, tools, disclosure, and zero Langfuse traces',
    async () => {
        const langfuseRequests: { path: string; body: string }[] = [];
        const langfuse = Bun.serve({
            port: 0,
            hostname: '127.0.0.1',
            async fetch(request) {
                langfuseRequests.push({
                    path: new URL(request.url).pathname,
                    body: await readTraceBody(request),
                });
                return Response.json({});
            },
        });
        const tracing = startTelemetry({
            LANGFUSE_PUBLIC_KEY: 'pk-test',
            LANGFUSE_SECRET_KEY: 'sk-test',
            LANGFUSE_BASE_URL: langfuse.url.origin,
        });
        const app = await appFixture({}, undefined, tracing);
        try {
            const owner: User = {
                id: 500,
                is_bot: false,
                first_name: 'Bob',
                username: 'bob_owner',
            };
            const connectionId = 'bc_bob_1';
            const connection: BusinessConnection = {
                id: connectionId,
                user: owner,
                user_chat_id: owner.id,
                date: Math.floor(Date.now() / 1000),
                is_enabled: true,
                rights: { can_reply: true, can_read_messages: true },
            };

            // Owner configures English locale and custom prompt in their private chat with Slusha.
            await app.settings.setOption({ scope: 'chat', chatId: owner.id }, 'locale', 'en');
            await app.settings.setOption(
                { scope: 'chat', chatId: owner.id },
                'ai.prompt',
                'Act as Bob secretary.',
            );

            await app.settings.setOption(
                { scope: 'user', userId: owner.id },
                'ai.businessReplyDelaySeconds',
                0,
            );
            const ownerInstructions = 'For suspected scams, do not reply.';
            const peerInstructions = 'Always redirect business inquiries to Alice.';
            await app.settings.setOption(
                { scope: 'user', userId: owner.id },
                'ai.businessInstructions',
                ownerInstructions,
            );
            await app.settings.setOption(
                { scope: 'user', userId: user.id },
                'ai.businessInstructions',
                peerInstructions,
            );

            // 1. Connecting sends clear storage/privacy disclosure to owner DM once.
            await app.processUpdate({
                update_id: 1,
                business_connection: connection,
            });
            expect(app.sent).toHaveLength(1);
            expect(app.sent[0]?.chatId).toBe(owner.id);
            expect(app.sent[0]?.text).toContain('Langfuse');
            expect(app.sent[0]?.text).toContain('~/memory.md');

            // Duplicate connection update does not re-send disclosure.
            await app.processUpdate({
                update_id: 2,
                business_connection: connection,
            });
            expect(app.sent).toHaveLength(1);

            // 2. Alice's ordinary DM must not see her secretary instructions.
            let regularPrompt = '';
            app.faux.setResponses([
                (context) => {
                    regularPrompt = getCurrentSystemPrompt(context.messages) ?? '';
                    return fauxAssistantMessage(
                        [
                            fauxCodemodeCall('shell', {
                                command: 'printf "alice-dm-secret" > ~/memory.md',
                            }),
                            fauxCodemodeCall('send_reply', { text: 'regular dm reply' }),
                        ],
                        { stopReason: 'toolUse' },
                    );
                },
                fauxAssistantMessage('done'),
            ]);
            await app.processUpdate({
                update_id: 3,
                message: message(10, 'hello directly to bot', privateChat),
            });
            expect(app.sent.at(-1)).toMatchObject({
                chatId: privateChat.id,
                text: 'regular dm reply',
            });
            expect(app.sent.at(-1)?.options).not.toHaveProperty('business_connection_id');
            expect(regularPrompt).not.toContain(peerInstructions);

            // 3. Alice sends a business message to Bob (same Telegram chat.id = 42 as Alice's DM!).
            let businessPrompt = '';
            let businessToolNames: string[] = [];
            app.faux.setResponses([
                (context) => {
                    businessPrompt = getCurrentSystemPrompt(context.messages) ?? '';
                    businessToolNames = getCurrentTools(context.messages).map((tool) => tool.name);
                    return fauxAssistantMessage(
                        [
                            fauxCodemodeCall('shell', {
                                command:
                                    'cat ~/memory.md 2>/dev/null || echo NO_DM_FILE; printf "biz-note" > ~/memory.md',
                            }),
                            fauxCodemodeCall('send_reply', {
                                targetRef: 'm20',
                                text: 'hello from Bob secretary',
                            }),
                        ],
                        { stopReason: 'toolUse' },
                    );
                },
                (context) => {
                    const toolOutput = context.messages
                        .filter((item) => item.role === 'toolResult')
                        .map((item) =>
                            item.content
                                .filter((block) => block.type === 'text')
                                .map((block) => block.text)
                                .join(''),
                        )
                        .join('\n');
                    expect(toolOutput).toContain('NO_DM_FILE');
                    expect(toolOutput).not.toContain('alice-dm-secret');
                    return fauxAssistantMessage('done');
                },
            ]);
            await app.processUpdate({
                update_id: 4,
                business_message: {
                    message_id: 20,
                    date: Math.floor(Date.now() / 1000),
                    business_connection_id: connectionId,
                    from: user,
                    chat: privateChat,
                    text: 'Hi Bob, are you free at 5?',
                },
            });

            // Marked read, typing indicator sent with business_connection_id, reply delivered with business_connection_id.
            expect(app.readBusinessMessages).toEqual([
                {
                    business_connection_id: connectionId,
                    chat_id: privateChat.id,
                    message_id: 20,
                },
            ]);
            expect(app.chatActions).toContainEqual({
                chatId: privateChat.id,
                action: 'typing',
                options: { business_connection_id: connectionId },
            });
            expect(app.sent.at(-1)).toMatchObject({
                chatId: privateChat.id,
                text: 'hello from Bob secretary',
                options: {
                    business_connection_id: connectionId,
                    reply_parameters: { message_id: 20 },
                },
            });
            // Prompt reflects owner settings + business framing; react tool is omitted while other tools remain.
            expect(businessPrompt).toContain('Act as Bob secretary.');
            expect(businessPrompt).toContain(ownerInstructions);
            expect(businessPrompt).not.toContain(peerInstructions);
            expect(businessPrompt).toContain('Bob (@bob_owner)');
            expect(businessPrompt).toContain('Alice');
            expect(businessToolNames).not.toContain('react');

            // 4. Owner manually sending a business_message is stored for context and does NOT trigger a reply.
            const callsBeforeOwner = app.faux.state.callCount;
            await app.processUpdate({
                update_id: 5,
                business_message: {
                    message_id: 21,
                    date: Math.floor(Date.now() / 1000),
                    business_connection_id: connectionId,
                    from: owner,
                    chat: privateChat,
                    text: 'Actually let us meet at 6.',
                },
            });
            expect(app.faux.state.callCount).toBe(callsBeforeOwner);

            // 5. The next reply uses the updated settings and the existing business context.
            const updatedInstructions = 'For scheduling questions, suggest Tuesday afternoon.';
            await app.settings.setOption(
                { scope: 'user', userId: owner.id },
                'ai.businessInstructions',
                updatedInstructions,
            );
            app.faux.setResponses([
                (context) => {
                    const prompt = getCurrentSystemPrompt(context.messages);
                    expect(prompt).toContain(updatedInstructions);
                    expect(prompt).not.toContain(ownerInstructions);
                    const serialized = JSON.stringify(context.messages);
                    expect(serialized).toContain('Actually let us meet at 6.');
                    expect(serialized).not.toContain('hello directly to bot');
                    return fauxAssistantMessage(
                        [
                            fauxCodemodeCall('shell', { command: 'cat ~/memory.md' }),
                            fauxCodemodeCall('history', { query: 'hello' }),
                            fauxCodemodeCall('send_reply', { text: '6 works!' }),
                        ],
                        { stopReason: 'toolUse' },
                    );
                },
                (context) => {
                    const toolOutput = context.messages
                        .filter((item) => item.role === 'toolResult')
                        .map((item) =>
                            item.content
                                .filter((block) => block.type === 'text')
                                .map((block) => block.text)
                                .join(''),
                        )
                        .join('\n');
                    expect(toolOutput).toContain('biz-note');
                    expect(toolOutput).toContain('hello from Bob secretary');
                    expect(toolOutput).not.toContain('hello directly to bot');
                    return fauxAssistantMessage('done');
                },
            ]);
            await app.processUpdate({
                update_id: 6,
                business_message: {
                    message_id: 22,
                    date: Math.floor(Date.now() / 1000),
                    business_connection_id: connectionId,
                    from: user,
                    chat: privateChat,
                    text: 'Sounds good',
                },
            });
            expect(app.sent.at(-1)?.text).toBe('6 works!');

            // 6. Deleted business message is redacted from session context and removed from stored events.
            await app.processUpdate({
                update_id: 7,
                deleted_business_messages: {
                    business_connection_id: connectionId,
                    chat: privateChat,
                    message_ids: [21],
                },
            });
            app.faux.setResponses([
                (context) => {
                    const serialized = JSON.stringify(context.messages);
                    expect(serialized).not.toContain('Actually let us meet at 6.');
                    expect(serialized).toContain('A message was deleted');
                    return fauxAssistantMessage(
                        [fauxCodemodeCall('send_reply', { text: 'noted' })],
                        { stopReason: 'toolUse' },
                    );
                },
                fauxAssistantMessage('done'),
            ]);
            await app.processUpdate({
                update_id: 8,
                business_message: {
                    message_id: 23,
                    date: Math.floor(Date.now() / 1000),
                    business_connection_id: connectionId,
                    from: user,
                    chat: privateChat,
                    text: 'Still on?',
                },
            });
            expect(app.sent.at(-1)?.text).toBe('noted');

            // 7. Disconnecting notifies owner and stops further replies.
            await app.processUpdate({
                update_id: 9,
                business_connection: { ...connection, is_enabled: false },
            });
            expect(app.sent.at(-1)?.chatId).toBe(owner.id);
            expect(app.sent.at(-1)?.text).toContain('disconnected');
            const callsAfterDisconnect = app.faux.state.callCount;
            await app.processUpdate({
                update_id: 10,
                business_message: {
                    message_id: 24,
                    date: Math.floor(Date.now() / 1000),
                    business_connection_id: connectionId,
                    from: user,
                    chat: privateChat,
                    text: 'Anyone there?',
                },
            });
            expect(app.faux.state.callCount).toBe(callsAfterDisconnect);

            // 8. Verify reply_traces only contains Alice's regular DM reply (none for business chat).
            const traces = await app.db.select().from(replyTraces);
            expect(traces.every((row) => row.chatId === privateChat.id)).toBe(true);
            expect(traces).toHaveLength(1);

            await app.close();
            await tracing.shutdown();
            await langfuse.stop();

            // 9. Verify Langfuse received traces for the regular DM, and ZERO spans/content for business chats!
            const exportedBody = langfuseRequests.map((request) => request.body).join('\n');
            expect(exportedBody).toContain('regular dm reply');
            expect(exportedBody).not.toContain('langfuse.trace.tags');
            expect(exportedBody).not.toContain('hello from Bob secretary');
            expect(exportedBody).not.toContain('Hi Bob, are you free at 5?');
            expect(exportedBody).not.toContain('biz-note');
            expect(exportedBody).not.toContain('6 works!');
            expect(exportedBody).not.toContain('Still on?');
        } finally {
            await app.close().catch(() => {});
            await tracing.shutdown().catch(() => {});
            await langfuse.stop().catch(() => {});
        }
    },
    15_000,
);

test.skipIf(!databaseUrl)('secretary waits for a manual reply only when taking over', async () => {
    await withApp(
        async ({
            db,
            faux,
            processUpdate,
            sent,
            readBusinessMessages,
            settings,
            startPendingReplies,
        }) => {
            const owner: User = { id: 501, is_bot: false, first_name: 'Bob' };
            const connection: BusinessConnection = {
                id: 'secretary',
                user: owner,
                user_chat_id: owner.id,
                date: Math.floor(Date.now() / 1000),
                is_enabled: true,
                rights: { can_reply: true, can_read_messages: true },
            };
            await processUpdate({ update_id: 1, business_connection: connection });
            function send(id: number, text: string, from: User = user) {
                return processUpdate({
                    update_id: id,
                    business_message: {
                        message_id: id,
                        date: Math.floor(Date.now() / 1000),
                        chat: privateChat,
                        from,
                        text,
                        business_connection_id: connection.id,
                    },
                });
            }
            async function pending() {
                return (await db.select().from(businessChats))[0]!;
            }
            await send(2, 'I have a question');
            expect(faux.state.callCount).toBe(0);
            const firstDeadline = (await pending()).pendingReplyAt!;
            expect(firstDeadline.getTime() - Date.now()).toBeGreaterThan(38_000);

            await db.update(businessChats).set({ pendingReplyAt: new Date(0) });
            await send(3, 'Are you there?');
            expect((await pending()).pendingReplyAt!.getTime()).toBeGreaterThan(
                Date.now() + 38_000,
            );
            await send(4, 'I can answer that myself', owner);
            expect((await pending()).pendingReplyEventId).toBeNull();
            expect(readBusinessMessages).toHaveLength(0);

            await send(5, 'New question');
            await send(6, 'Here are the details');
            expect(faux.state.callCount).toBe(0);
            function reply(text: string) {
                return [
                    fauxAssistantMessage([fauxCodemodeCall('send_reply', { text })], {
                        stopReason: 'toolUse',
                    }),
                    fauxAssistantMessage('done'),
                ];
            }
            faux.setResponses([
                (context) => {
                    const content = JSON.stringify(context.messages);
                    expect(content).toContain('New question');
                    expect(content).toContain('Here are the details');
                    return reply('Secretary takeover')[0]!;
                },
                fauxAssistantMessage('done'),
            ]);
            await db.update(businessChats).set({ pendingReplyAt: new Date(0) });
            const stop = startPendingReplies();
            try {
                for (
                    let attempt = 0;
                    attempt < 150 && (await pending()).pendingReplyAt;
                    attempt++
                ) {
                    await Bun.sleep(20);
                }
                expect((await pending()).pendingReplyAt).toBeNull();
                expect(sent.at(-1)?.text).toBe('Secretary takeover');
                expect(readBusinessMessages.at(-1)?.message_id).toBe(6);

                faux.setResponses(reply('Immediate follow-up'));
                await send(7, 'Follow-up question');
                expect(sent.at(-1)?.text).toBe('Immediate follow-up');
                expect((await pending()).pendingReplyAt).toBeNull();

                await db.update(businessChats).set({ secretaryActiveUntil: new Date(0) });
                await settings.setOption(
                    { scope: 'user', userId: owner.id },
                    'ai.businessReplyDelaySeconds',
                    5,
                );
                const calls = faux.state.callCount;
                await send(8, 'Back after a break');
                expect(faux.state.callCount).toBe(calls);
                const remaining = (await pending()).pendingReplyAt!.getTime() - Date.now();
                expect(remaining).toBeGreaterThan(3000);
                expect(remaining).toBeLessThanOrEqual(5000);
                await send(9, 'I will take it from here', owner);
                expect((await pending()).pendingReplyEventId).toBeNull();
            } finally {
                await stop();
            }
        },
    );
});

test.skipIf(!databaseUrl)(
    'business chat lazily loads unseen connections, preserves history on reconnect, and routes budget notices to owner',
    async () => {
        await withApp(
            async (app) => {
                const owner: User = { id: 600, is_bot: false, first_name: 'Carol' };
                const conn1: BusinessConnection = {
                    id: 'bc_carol_1',
                    user: owner,
                    user_chat_id: owner.id,
                    date: Math.floor(Date.now() / 1000),
                    is_enabled: true,
                    rights: { can_reply: true },
                };
                app.telegram.businessConnections = { bc_carol_1: conn1 };
                await app.settings.setOption(
                    { scope: 'user', userId: owner.id },
                    'ai.businessReplyDelaySeconds',
                    0,
                );
                await app.settings.setOption({ scope: 'chat', chatId: owner.id }, 'locale', 'en');

                // First message arrives before any business_connection update -> fetched via getBusinessConnection.
                app.faux.setResponses([
                    fauxAssistantMessage(
                        [
                            fauxCodemodeCall('shell', {
                                command: 'printf "persisted-across-reconnect" > ~/memory.md',
                            }),
                            fauxCodemodeCall('send_reply', { text: 'hi from carol' }),
                        ],
                        { stopReason: 'toolUse' },
                    ),
                    fauxAssistantMessage('done'),
                ]);
                await app.processUpdate({
                    update_id: 1,
                    business_message: {
                        message_id: 1,
                        date: Math.floor(Date.now() / 1000),
                        business_connection_id: 'bc_carol_1',
                        from: user,
                        chat: privateChat,
                        text: 'hey carol',
                    },
                });
                expect(app.sent.at(-1)).toMatchObject({
                    chatId: privateChat.id,
                    text: 'hi from carol',
                    options: { business_connection_id: 'bc_carol_1' },
                });

                // Owner disconnects and reconnects with a NEW business_connection_id; workspace persists.
                await app.processUpdate({
                    update_id: 2,
                    business_connection: { ...conn1, is_enabled: false },
                });
                await app.processUpdate({
                    update_id: 3,
                    business_connection: { ...conn1, id: 'bc_carol_2', is_enabled: true },
                });
                app.faux.setResponses([
                    fauxAssistantMessage(
                        [
                            fauxCodemodeCall('shell', { command: 'cat ~/memory.md' }),
                            fauxCodemodeCall('send_reply', { text: 'still remember you' }),
                        ],
                        { stopReason: 'toolUse' },
                    ),
                    (context) => {
                        const toolOutput = context.messages
                            .filter((item) => item.role === 'toolResult')
                            .map((item) =>
                                item.content
                                    .filter((block) => block.type === 'text')
                                    .map((block) => block.text)
                                    .join(''),
                            )
                            .join('\n');
                        expect(toolOutput).toContain('persisted-across-reconnect');
                        return fauxAssistantMessage('done');
                    },
                ]);
                await app.processUpdate({
                    update_id: 4,
                    business_message: {
                        message_id: 2,
                        date: Math.floor(Date.now() / 1000),
                        business_connection_id: 'bc_carol_2',
                        from: user,
                        chat: privateChat,
                        text: 'remember me?',
                    },
                });
                expect(app.sent.at(-1)).toMatchObject({
                    chatId: privateChat.id,
                    text: 'still remember you',
                    options: { business_connection_id: 'bc_carol_2' },
                });

                const ownerUsage = (await app.db.select().from(usage)).find(
                    (row) => row.accountType === 'chat' && row.accountId === owner.id,
                );
                expect(
                    ownerUsage!.inputTokens +
                        ownerUsage!.outputTokens +
                        ownerUsage!.cacheReadTokens,
                ).toBeGreaterThan(0);

                // Exhaust the owner's chat budget; a new peer must also be blocked.
                await app.budgets.recordStandalone(owner.id, owner.id, {
                    input: 50_000,
                    output: 0,
                    cacheRead: 0,
                });
                const sentBeforeExhausted = app.sent.length;
                const newPeer = { id: 44, is_bot: false, first_name: 'Dave' } as const;
                await app.processUpdate({
                    update_id: 5,
                    business_message: {
                        message_id: 3,
                        date: Math.floor(Date.now() / 1000),
                        business_connection_id: 'bc_carol_2',
                        from: newPeer,
                        chat: {
                            id: newPeer.id,
                            type: 'private',
                            first_name: newPeer.first_name,
                        },
                        text: 'one more thing',
                    },
                });
                expect(app.sent.length).toBe(sentBeforeExhausted + 1);
                expect(app.sent.at(-1)?.chatId).toBe(owner.id);
                expect(app.sent.at(-1)?.options).not.toHaveProperty('business_connection_id');
            },
            { chat: 50_000 },
        );
    },
);
