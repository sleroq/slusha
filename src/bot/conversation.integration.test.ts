import { expect, test } from 'bun:test';
import { join } from 'node:path';
import {
    createModels,
    fauxAssistantMessage,
    fauxProvider,
    fauxToolCall,
    getCurrentSystemPrompt,
    getCurrentTools,
    type Message,
} from '@earendil-works/pi-ai';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { Api } from 'grammy';
import type { Update, User } from 'grammy/types';
import postgres from 'postgres';
import { fauxCodemodeCall } from '../agent/codemode-fixture';
import { createAgentSessions, PostgresStorage } from '../agent';
import type { ReminderActions } from '../agent/reminders';
import { createCharacters } from '../characters';
import { createDb } from '../db/client';
import { chats, conversations, events, updates, usage } from '../db/schema';
import { createSandbox } from '../sandbox';
import { createSettings } from '../settings';
import { createIngestion } from '../telegram/ingestion';
import { createTelegramTyping } from '../telegram/typing';
import { startTelemetry } from '../telemetry';
import { createBudgets, type BudgetLimits } from './budget';
import { createAgentActions, createConversationHandler } from './conversation';
import { reminderSource } from './events';
import { pendingRuns, resumeRequest, startRecovery } from './recovery';

type TelegramFailures = {
    sendError?: { code: number; description: string; after?: number };
    memberError?: { code: number; description: string };
    files?: string[];
    customEmojiRequests?: string[][];
    onChatAction?: (signal: AbortSignal) => Promise<void>;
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
) {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');

    const schema = `bot_test_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    const url = new URL(databaseUrl);
    url.searchParams.set('options', `-c search_path=${schema}`);
    const { db, sql, close } = createDb(url.toString());
    const sandbox = createSandbox({ db });
    let sessions: Awaited<ReturnType<typeof createAgentSessions>> | undefined;
    try {
        await migrate(db, {
            migrationsFolder: join(import.meta.dir, '../db/migrations'),
            migrationsSchema: schema,
        });
        const sent: { chatId: number | string; text: string; options: object }[] = [];
        const editedEphemeral: { text: string }[] = [];
        const chatActions: { chatId: number | string; action: string; options: object }[] = [];
        const deleted: number[] = [];
        const leftChats: unknown[] = [];
        const resetChats: number[] = [];
        const telegram: TelegramFailures = {};
        const api = new Api('123:test', {
            fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
                const request = new Request(input, init);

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

                if (request.url.endsWith('/getChatMember')) {
                    if (telegram.memberError)
                        return Response.json({
                            ok: false,
                            error_code: telegram.memberError.code,
                            description: telegram.memberError.description,
                        });
                    return Response.json({ ok: true, result: { status: 'member', user } });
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

                if (!request.url.endsWith('/sendMessage'))
                    throw new Error('Unexpected Telegram request');
                const { chat_id: chatId, text, ...options } = await request.json();
                sent.push({ chatId, text, options });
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
        const settings = createSettings(db, { models: ['test'], defaultModel: 'test' });
        const typing = createTelegramTyping(api);
        const actions = createAgentActions({
            db,
            api,
            typing,
            settings,
            async shell(key, command) {
                const result = await sandbox.execute({ chatId: key.chatId, command });
                return `${result.stdout}\n${result.stderr}\nExit code: ${result.exitCode}`;
            },
        });
        let reminderHandler = Promise.withResolvers<ReminderActions['fire']>();
        const budgets = createBudgets(db, limits);
        async function openSessions(recover = false) {
            reminderHandler = Promise.withResolvers<ReminderActions['fire']>();
            const pending = recover ? await pendingRuns(db, 900_000) : [];
            const opened = await createAgentSessions({
                storage: await PostgresStorage.open(sql),
                models,
                actions,
                readAgentFile: (key) => sandbox.readAgentFile(key),
                telemetry: tracing?.telemetry,
                reminders: {
                    source: (key) => reminderSource(db, settings, key),
                    fire: async (...args) => (await reminderHandler.promise)(...args),
                },
                recoverOnStartup: async (key) => {
                    if (!(await settings.isChatAllowed(key.chatId))) return undefined;
                    return resumeRequest(pending, key);
                },
            });
            return { opened, recovery: startRecovery(opened, budgets, pending) };
        }
        ({ opened: sessions } = await openSessions());
        const characters = createCharacters({
            db,
            generateNames: async () => ['Мира'],
            fetch: async (url) => {
                if (url.hostname === 'gateway.chub.ai')
                    return Response.json({
                        data: { nodes: [{ id: 12, name: 'Mira', fullPath: 'author/mira' }] },
                    });
                return Response.json({
                    data: {
                        name: 'Mira',
                        description: 'A curious stargazer',
                        personality: 'gentle',
                    },
                });
            },
        });
        let recovery: ReturnType<typeof startRecovery> | undefined;
        const handlerOptions = {
            db,
            api,
            typing,
            sessions,
            characters,
            botId: 99,
            botUsername: 'slusha_bot',
            botToken: 'test',
            settings,
            budgets,
            async waitForRecovery(chatId: number) {
                await recovery?.waitForChat(chatId);
            },
            imageModels: new Set(['test']),
            adminIds: [42],
            lookupTrace: tracing?.lookupTrace,
            async resetFiles(chatId: number) {
                resetChats.push(chatId);
            },
        };
        function startHandler() {
            const handler = createConversationHandler(handlerOptions);
            reminderHandler.resolve(handler.processReminder);
            return handler;
        }
        let processUpdate = startHandler();
        return {
            db,
            faux,
            sent,
            editedEphemeral,
            chatActions,
            deleted,
            leftChats,
            resetChats,
            telegram,
            imageModels: handlerOptions.imageModels,
            restart(this: void) {
                processUpdate = startHandler();
            },
            async reopen(this: void, whileOffline: () => Promise<void>) {
                await sessions!.close();
                await whileOffline();
                const reopened = await openSessions(true);
                sessions = handlerOptions.sessions = reopened.opened;
                recovery = reopened.recovery;
                processUpdate = startHandler();
            },
            processUpdate: (...args: Parameters<typeof processUpdate>) => processUpdate(...args),
            actions,
            settings,
            get sessions() {
                return sessions!;
            },
            async snapshot(this: void) {
                await sessions!.close();
                for (const table of durableTables) {
                    await sql.unsafe(`DROP TABLE IF EXISTS "${table}_snap"`);
                    await sql.unsafe(`CREATE TABLE "${table}_snap" AS TABLE "${table}"`);
                }
                ({ opened: sessions } = await openSessions());
                handlerOptions.sessions = sessions;
                processUpdate = startHandler();
            },
            async restore(this: void) {
                await sessions!.close();
                for (const table of durableTables) {
                    await sql.unsafe(`TRUNCATE "${table}"`);
                    await sql.unsafe(`INSERT INTO "${table}" SELECT * FROM "${table}_snap"`);
                }
                ({ opened: sessions } = await openSessions());
                handlerOptions.sessions = sessions;
                processUpdate = startHandler();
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

function update(
    id: number,
    text: string,
    chat: NonNullable<Update['message']>['chat'] = privateChat,
    date?: number,
): Update {
    return { update_id: id, message: message(id, text, chat, date) };
}

test.skipIf(!databaseUrl)(
    'persisted message reaches the agent and send_reply uses its Telegram reference',
    async () => {
        await withApp(async ({ db, faux, sent, processUpdate }) => {
            let context = '';
            let persisted = false;
            faux.setResponses([
                async (input) => {
                    context = JSON.stringify(input.messages);
                    persisted =
                        (await db.select().from(events).where(eq(events.updateId, 1))).length === 1;
                    return fauxAssistantMessage(
                        [fauxCodemodeCall('send_reply', { targetRef: 'm1', text: 'hello' })],
                        { stopReason: 'toolUse' },
                    );
                },
                fauxAssistantMessage('done'),
            ]);
            await processUpdate(update(1, 'hello agent'));
            expect(persisted).toBe(true);
            expect(context).toContain('[m1] Alice: hello agent');
            expect(sent).toEqual([
                { chatId: 42, text: 'hello', options: { reply_parameters: { message_id: 1 } } },
            ]);
            const rows = await db.select().from(events);
            expect(rows.map((row) => row.kind)).toEqual(['message', 'bot_message']);
            expect(rows[1]?.messageId).toBe(1001);
        });
    },
);

test.skipIf(!databaseUrl)('send_reply can mix replies and plain posts in a topic', async () => {
    await withApp(async ({ db, faux, sent, processUpdate }) => {
        faux.setResponses([
            fauxAssistantMessage(
                [
                    fauxToolCall('codemode', {
                        code: `
                            await tools.send_reply({ targetRef: 'm1', text: 'First' });
                            await tools.send_reply({ text: 'Second' });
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
                options: { message_thread_id: 7, reply_parameters: { message_id: 1 } },
            },
            { chatId: group.id, text: 'Second', options: { message_thread_id: 7 } },
        ]);
        const rows = await db
            .select({ chatId: events.chatId, topicId: events.topicId, messageId: events.messageId })
            .from(events)
            .where(eq(events.kind, 'bot_message'))
            .orderBy(events.messageId);
        expect(rows).toEqual([
            { chatId: group.id, topicId: 7, messageId: 1001 },
            { chatId: group.id, topicId: 7, messageId: 1002 },
        ]);
    });
});

test.skipIf(!databaseUrl)('leave_chat leaves only the current group or supergroup', async () => {
    await withApp(async ({ faux, leftChats, processUpdate }) => {
        function runTool(code: string, expected: string) {
            faux.setResponses([
                fauxAssistantMessage([fauxToolCall('codemode', { code })], {
                    stopReason: 'toolUse',
                }),
                ({ messages }) => {
                    const result = messages.at(-1);
                    expect(result).toMatchObject({ role: 'toolResult', isError: false });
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

test.skipIf(!databaseUrl)('sends Markdown replies as Telegram entities', async () => {
    await withApp(async ({ faux, sent, processUpdate }) => {
        faux.setResponses([
            fauxAssistantMessage(
                [
                    fauxCodemodeCall('send_reply', {
                        targetRef: 'm1',
                        text: '🧪 **Results**: use `x_y` ([docs](https://example.com)).\nUnclosed **bold',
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
                    entities: [
                        { type: 'bold', offset: 3, length: 7 },
                        { type: 'code', offset: 16, length: 3 },
                        { type: 'text_link', offset: 21, length: 4, url: 'https://example.com' },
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
            await processUpdate(
                { update_id: 3, message: { ...message(3, groupText, group), ...topic } },
                { deferReply: true },
            );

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
                { chatId: user.id, text: 'One ticket covers both days.', options: {} },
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
            expect(sent).toEqual([{ chatId: user.id, text: 'Private answer', options: {} }]);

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
    'a reminder requested from a group can be listed in private and fires there after restart',
    async () => {
        await withApp(async ({ db, faux, sent, processUpdate, reopen }) => {
            await processUpdate(update(1, '/start'));
            sent.length = 0;
            await processUpdate(update(2, 'The workshop registration opens tomorrow.', group), {
                deferReply: true,
            });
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
            expect(sent).toEqual([{ chatId: user.id, text: 'I’ll remind you here.', options: {} }]);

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
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate(update(4, 'List my reminders'));
            expect(listing).toContain('Register for the workshop');
            expect(listing).toContain(' / send_dm hidden');
            expect(dmPrompt).not.toContain('tools.send_dm');

            let dueInput = '';
            const answered = Promise.withResolvers<void>();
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
                () => {
                    answered.resolve();
                    return fauxAssistantMessage('done');
                },
            ]);
            await reopen(async () => {
                expect(Date.now()).toBeLessThan(deadline);
                await Bun.sleep(deadline - Date.now() + 50);
            });
            await answered.promise;
            expect(dueInput).toContain('Scheduled reminder triggered');
            expect(dueInput).toContain('Register for the workshop');
            expect(dueInput).not.toContain('sourceRef');
            expect(sent.slice(1)).toEqual([
                { chatId: user.id, text: 'Time to register for the workshop!', options: {} },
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
            for (const text of ['I’ll remind you here.', 'Time to register for the workshop!']) {
                expect(dmTranscript).toContain(text);
                expect(dmHistory).toContain(text);
            }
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
                    return fauxAssistantMessage('done');
                },
                fauxAssistantMessage([schedule('Take out the recycling', deadline - 100)], {
                    stopReason: 'toolUse',
                }),
                fauxAssistantMessage('done'),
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
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate(update(3, 'Cancel the recycling reminder'));
            expect(scheduled).toContain('was already scheduled');
            expect(listing.match(/Water the plants/g)).toHaveLength(1);
            expect(listing).toContain('Take out the recycling');
            expect(confirmation).toContain(`Canceled reminder ${canceledId}`);
            expect(sent).toHaveLength(0);

            let dueInput = '';
            const answered = Promise.withResolvers<void>();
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
                () => {
                    answered.resolve();
                    return fauxAssistantMessage('done');
                },
            ]);
            await reopen(async () => {
                expect(Date.now()).toBeLessThan(deadline);
                await Bun.sleep(deadline - Date.now() + 50);
            });
            await answered.promise;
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
    'Langfuse receives visible chat history and delivered replies but not opted-out messages',
    async () => {
        const exports: string[] = [];
        const collector = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            async fetch(request) {
                exports.push(await request.text());
                return Response.json({});
            },
        });
        const tracing = startTelemetry({
            LANGFUSE_BASE_URL: collector.url.origin,
            LANGFUSE_PUBLIC_KEY: 'test',
            LANGFUSE_SECRET_KEY: 'test',
        });

        const code = `await tools.send_reply({ targetRef: 'm6', text: 'delivered reply sentinel' });
return ['raw codemode', 'result sentinel'].join(' ');`;
        try {
            const app = await appFixture({}, 1000, tracing);
            try {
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
                await app.processUpdate(
                    update(4, `over-budget sentinel ${'x'.repeat(500)}`, group),
                    {
                        deferReply: true,
                    },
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
                    fauxAssistantMessage('final model text sentinel'),
                ]);
                await app.processUpdate({
                    update_id: 6,
                    message: {
                        ...message(6, 'Slusha, can you reply?', group),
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
                        quote: { text: 'pick', position: '🧪 pick or '.length, is_manual: true },
                    },
                });
                expect(app.sent.at(-1)).toMatchObject({
                    text: 'delivered reply sentinel',
                    options: { reply_parameters: { message_id: 6 } },
                });
                expect(app.sent.at(-1)?.options).not.toHaveProperty('message_thread_id');
                const history = await app.actions.history!({ chatId: group.id, topicId: 0 }, {});
                expect(history).toContain(
                    'Reply context [m40] Bob: 🧪 pick or **pick** this\n[Telegram attachment: video]',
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
        expect(wire).toContain('final model text sentinel');
        expect(wire).toContain('delivered reply sentinel');
        expect(wire).not.toContain('opted-out sentinel');
        expect(wire).not.toContain('system instruction sentinel');
        expect(wire).not.toContain('other topic sentinel');
        expect(wire).not.toContain('over-budget sentinel');
        expect(wire).not.toContain('raw codemode result sentinel');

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
        expect(generations).toHaveLength(2);
        const inputs = generations.map((span: any) => JSON.parse(field(span, 'input')!));
        expect(inputs[0]).toContainEqual({
            role: 'user',
            content: expect.stringContaining('visible history sentinel'),
        });
        expect(inputs[1].slice(0, inputs[0].length)).toEqual(inputs[0]);
        expect(JSON.parse(field(generations[0], 'input')!)).toContainEqual({
            role: 'user',
            content: expect.stringContaining(
                'Reply context [m40] Bob: 🧪 pick or **pick** this\n[Telegram attachment: video]',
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
        });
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
        expect(JSON.parse(field(generations[1], 'output')!)).toEqual([
            { role: 'assistant', content: 'final model text sentinel' },
        ]);
        expect(result.toolCallId).toEndWith('/c1');
        expect(delivery.traceId).toBe(generations[0].traceId);
    },
);

test.skipIf(!databaseUrl)(
    'replying with /trace sends only the bot admin an ephemeral exact trace',
    async () => {
        const requests: string[] = [];
        let projectRequests = 0;
        const observations: { traceId: string | null; type: string | null; at: number }[] = [];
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
                requests.push(await request.text());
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

                app.restart();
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

        const spans = requests.flatMap((body) =>
            JSON.parse(body).resourceSpans.flatMap((resource: any) =>
                resource.scopeSpans.flatMap((scope: any) => scope.spans),
            ),
        );
        const success = spans.find(
            (span: any) =>
                span.name === 'pi.durable.phase' &&
                JSON.stringify(span.attributes).includes('reply to inspect'),
        );
        const failure = spans.find(
            (span: any) =>
                span.name === 'pi.ai.request' &&
                span.attributes.some(
                    (attribute: any) =>
                        attribute.key === 'stop' && attribute.value.stringValue === 'error',
                ),
        );
        expect(success?.traceId).toBeDefined();
        expect(failure?.traceId).toBeDefined();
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
                    return fauxAssistantMessage('done');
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
    'model errors use a safe, specific reply only for the training denial',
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
        await withApp(async ({ db, faux, sent, deleted, telegram, restart, processUpdate }) => {
            telegram.sendError = {
                code: 400,
                description: 'Bad Request: not enough rights to send text messages to the chat',
            };
            faux.setResponses([
                fauxAssistantMessage(
                    [fauxCodemodeCall('send_reply', { targetRef: 'm1', text: 'first reply' })],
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
                restart();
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
                expect(sent.at(-1)).toEqual({
                    chatId: group.id,
                    text: 'Checking rights',
                    options: { message_thread_id: 7 },
                });
                telegram.sendError = undefined;
                faux.setResponses([fauxAssistantMessage('done')]);
                batches.push([
                    {
                        update_id: 3,
                        message: {
                            ...message(3, 'slusha restored', group),
                            is_topic_message: true,
                            message_thread_id: 7,
                        },
                    },
                ]);
                await done(3);
                expect(faux.state.callCount).toBe(calls + 1);
                expect((await db.select().from(chats))[0]?.sendBlocked).toBe(false);
                expect(deleted).toHaveLength(1);
                expect((await db.select().from(events)).map((row) => row.updateId)).toEqual([
                    1, 2, 3,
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
            telegram.memberError = { code: 400, description: 'Bad Request: chat not found' };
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
            expect(processUpdate(update(1, '/budget'))).rejects.toThrow('Too Many Requests');
            expect(await db.select().from(events).where(eq(events.updateId, 1))).toHaveLength(1);
            expect((await db.select().from(chats))[0]?.sendBlocked).toBe(false);
            telegram.sendError = undefined;
            await processUpdate(update(1, '/budget'));
            expect(await db.select().from(events).where(eq(events.updateId, 1))).toHaveLength(1);
        });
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
                'color=red:s=1200x800:d=0.1',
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
            const cases: {
                message: Partial<NonNullable<Update['message']>>;
                file?: string;
                kind?: string;
                lookup?: boolean;
                text?: string;
                textModel?: boolean;
            }[] = [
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
                await withApp(async ({ faux, processUpdate, telegram, imageModels }) => {
                    if (scenario.textModel) imageModels.clear();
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
                    const encoded = context.match(/"data":"([^"]+)","mimeType":"image\/png"/)?.[1];
                    if (!scenario.file) {
                        expect(encoded).toBeUndefined();
                        expect(context).not.toContain('Telegram previews');
                        return;
                    }
                    expect(context).toContain(
                        `[Telegram previews (still images, in order): ${scenario.kind}]`,
                    );
                    expect(encoded).toBeDefined();
                    const png = Buffer.from(encoded!, 'base64');
                    expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
                    expect(
                        Math.max(png.readUInt32BE(16), png.readUInt32BE(20)),
                    ).toBeLessThanOrEqual(768);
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
        await withApp(async ({ db, faux, sent, processUpdate }) => {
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
                processUpdate,
                api: {
                    async getUpdates(_options, signal) {
                        if (!polled) {
                            polled = true;
                            return [update(1, 'first message'), update(2, 'second message')];
                        }
                        await new Promise<void>((resolve) =>
                            signal?.addEventListener('abort', () => resolve(), { once: true }),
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

                expect(context).toContain('first message');
                expect(context).toContain('second message');
                expect(faux.state.callCount).toBe(2);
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
                    return fauxAssistantMessage('done');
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
            faux.setResponses([fauxAssistantMessage('done')]);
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
                    return fauxAssistantMessage('done');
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
            expect(processUpdate(update(2, '/forget'))).rejects.toThrow('interrupted reset');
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
        faux.setResponses([fauxAssistantMessage('hello')]);
        await processUpdate(update(101, 'Привет, Мира!', group));
        expect(faux.state.callCount).toBe(count + 1);
    });
});

test.skipIf(!databaseUrl)(
    'reply triggers and prompt settings apply global, chat and user overrides',
    async () => {
        await withApp(async ({ faux, settings, processUpdate }) => {
            await settings.setOption({ scope: 'global' }, 'randomReplyProbability', 0);
            await settings.setOption({ scope: 'global' }, 'names', ['globalname']);
            await settings.setOption({ scope: 'chat', chatId: group.id }, 'names', ['roomname']);
            await settings.setOption({ scope: 'user', userId: user.id }, 'names', ['specialname']);
            await processUpdate(update(1, 'roomname', group));
            expect(faux.state.callCount).toBe(0);
            await processUpdate(update(2, '/language en', group));
            await processUpdate(update(3, '/hatemode', group));
            let prompt = '';
            faux.setResponses([
                (input) => {
                    prompt = JSON.stringify(input);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate(update(4, 'specialname hello', group));
            expect(faux.state.callCount).toBe(1);
            expect(prompt).toContain('preferred chat language is en');
            expect(prompt).toContain('playful hater');
        });
    },
);

test.skipIf(!databaseUrl)('only Slusha admins can toggle the shell tool', async () => {
    await withApp(async ({ faux, processUpdate, sent, settings }) => {
        const bob = { id: 43, is_bot: false, first_name: 'Bob' };
        await processUpdate({
            update_id: 5,
            message: {
                ...message(1, '/shell off', { id: bob.id, type: 'private', first_name: 'Bob' }),
                from: bob,
            },
        });
        expect((await settings.resolve(bob.id, bob.id)).shellEnabled).toBe(true);
        expect(sent.at(-1)?.text).toContain('администраторы Слюши');

        await processUpdate(update(1, '/shell off'));
        let offered: string[] = [];
        let prompt = '';
        faux.setResponses([
            (input) => {
                offered = getCurrentTools(input.messages).map((tool) => tool.name);
                prompt = JSON.stringify(input.messages);
                return fauxAssistantMessage('done');
            },
        ]);
        await processUpdate(update(2, 'hello'));
        expect(offered).toEqual(['codemode']);
        expect(prompt).not.toContain('Run a host-authorized command');
        await processUpdate(update(3, '/shell on'));
        faux.setResponses([
            (input) => {
                offered = getCurrentTools(input.messages).map((tool) => tool.name);
                prompt = JSON.stringify(input.messages);
                return fauxAssistantMessage('done');
            },
        ]);
        await processUpdate(update(4, 'hello again'));
        expect(offered).toEqual(['codemode']);
        expect(prompt).toContain('Run a host-authorized command');
    });
});

test.skipIf(!databaseUrl)(
    'usage is charged to user and chat and an exhausted user cannot generate',
    async () => {
        await withApp(
            async ({ db, faux, sent, processUpdate }) => {
                faux.setResponses([fauxAssistantMessage('a response with tokens')]);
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
    'old group messages do not generate; edits and reactions enter later context',
    async () => {
        await withApp(async ({ db, faux, processUpdate }) => {
            const old = Math.floor(Date.now() / 1000) - 3600;
            await processUpdate(update(1, 'slusha old message', group, old));
            expect(faux.state.callCount).toBe(0);

            await processUpdate({
                update_id: 2,
                edited_message: { ...message(1, 'edited old message', group, old), edit_date: old },
            });
            await processUpdate({
                update_id: 3,
                edited_message: { ...message(1, 'edited again', group, old), edit_date: old },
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
                    return fauxAssistantMessage('done');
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

test.skipIf(!databaseUrl)(
    'rotation reseeds only 20 eligible events and releases opted-in history without replaying tools',
    async () => {
        const app = await appFixture({}, 4096);
        try {
            const { db, faux, sent, processUpdate, actions, sessions } = app;
            faux.setResponses([
                fauxAssistantMessage(
                    [fauxCodemodeCall('send_reply', { targetRef: 'm1', text: 'one side effect' })],
                    { stopReason: 'toolUse' },
                ),
                fauxAssistantMessage('done'),
            ]);
            await processUpdate(update(1, 'initial'));
            sessions.shouldRotate = async () => true;
            for (let id = 2; id <= 56; id++)
                await processUpdate(update(id, `buffer-${id}`), { deferReply: true });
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
            expect(actions.reply(key, { targetRef: 'm58', text: 'hidden' })).rejects.toThrow(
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
            expect(actions.reply(key, { targetRef: 'm61', text: 'hidden' })).rejects.toThrow(
                'not available',
            );
            expect(context).toContain('trigger rotation');
            expect(context).toContain('released secret');
            expect(context).not.toContain('still hidden');
            expect(context).not.toContain('buffer-37');
            expect(context).toContain('buffer-38');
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
            const { db, faux, processUpdate, snapshot, sent } = app;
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
                now += 10 * 60 * 1000 - 1;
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
                expect(context).toContain('old assistant transcript');
                expect(context).toContain('toolCall');

                now += 10 * 60 * 1000 - 1;
                await processUpdate(update(3, 'passive recent history'), { deferReply: true });
                expect((await db.select().from(conversations))[0]?.generation).toBe(0);
                await snapshot();
                now += 1;
                const sessions = app.sessions;
                const run = sessions.run.bind(sessions);
                sessions.run = async (key, input) => {
                    // The old Telegram reply was seeded, but isn't a model generation.
                    expect(await sessions.shouldRotate(key, input.model)).toBe(false);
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
                expect(context).toContain('initial history');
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
            expect(actions.reply(key, { targetRef: 'm3', text: 'hidden' })).rejects.toThrow(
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
            await processUpdate(update(2, `huge-seed-${'x'.repeat(1000)}`), { deferReply: true });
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
    await withApp(async ({ actions, processUpdate }) => {
        await processUpdate(update(1, 'older unique record'), { deferReply: true });
        for (let id = 2; id <= 105; id++)
            await processUpdate(update(id, `message ${id}`), { deferReply: true });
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
            await processUpdate(update(2, 'second seed'), { deferReply: true });
            const append = sessions.append.bind(sessions);
            let count = 0;
            sessions!.append = async (key, event) => {
                if (++count === 2) throw new Error('interrupted seed');
                return append(key, event);
            };
            expect(processUpdate(update(3, 'trigger'))).rejects.toThrow('interrupted seed');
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
    'rotation uses the latest context threshold and restores recent history after forget',
    async () => {
        const app = await appFixture({}, 10000);
        try {
            const { db, faux, processUpdate, resetChats } = app;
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
            faux.setResponses([fauxAssistantMessage('x'.repeat(40000))]);
            await processUpdate(topic(4, 'slusha grow', 1));
            expect(
                (await db.select().from(conversations).where(eq(conversations.topicId, 1)))[0]
                    ?.generation,
            ).toBe(1);

            await processUpdate(topic(5, 'other topic secret', 2), { deferReply: true });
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
            await processUpdate(topic(7, '/lobotomy confirm', 1));
            expect(resetChats).toEqual([group.id]);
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
                    [fauxCodemodeCall('send_reply', { targetRef: 'm1', text: 'baseline reply' })],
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
            expect(transcript.match(/\[m1001\] Slusha: baseline reply/g)).toHaveLength(1);
            expect(transcript.match(/missing user text/g)).toHaveLength(1);
            expect(transcript.match(/\[m1002\] Slusha: durable bot reply/g)).toHaveLength(1);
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
                { key: 'ai.chatActionsToolDescription', value: 'action guidance' },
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
            expect(prompt).toContain('action guidance');
            expect(prompt).not.toContain('group guidance');

            await settings.setOption({ scope: 'chat', chatId: group.id }, 'hateMode', true);
            await processUpdate({
                update_id: 102,
                message: {
                    ...message(102, 'channel post', group),
                    is_automatic_forward: true,
                    from: { ...user, is_bot: true },
                },
            });
            faux.setResponses([
                (input) => {
                    prompt = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate({
                update_id: 103,
                message: { ...message(103, 'slusha hi', group), message_thread_id: 102 },
            });
            expect(prompt).toContain('group guidance');
            expect(prompt).toContain('comment guidance');
            expect(prompt).toContain('hate guidance');
            expect(prompt).not.toContain('private guidance');

            await processUpdate({
                update_id: 104,
                message: message(104, '/character set 12', group),
            });
            faux.setResponses([
                (input) => {
                    prompt = JSON.stringify(input.messages);
                    return fauxAssistantMessage('done');
                },
            ]);
            await processUpdate({ update_id: 105, message: message(105, 'slusha hi', group) });
            expect(prompt).toContain('A curious stargazer');
            expect(prompt).not.toContain('default character prompt');
        });
    },
);

test.skipIf(!databaseUrl)(
    'splits formatted replies longer than 4096 chars and treats permanent 400 send errors as non-retryable',
    async () => {
        await withApp(async ({ db, faux, sent, telegram, processUpdate }) => {
            const longReply = `**${'a'.repeat(3000)}\n${'b'.repeat(3000)}**`;
            faux.setResponses([
                fauxAssistantMessage(
                    [fauxCodemodeCall('send_reply', { targetRef: 'm1', text: longReply })],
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
                    entities: [{ type: 'bold', offset: 0, length: 3000 }],
                },
            });
            expect(sent[1]).toEqual({
                chatId: group.id,
                text: 'b'.repeat(3000),
                options: {
                    message_thread_id: 7,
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
                    return fauxAssistantMessage('done');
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
            expect(context.slice(-3)).toMatchObject([
                {
                    role: 'assistant',
                    content: [{ type: 'text', text: `[m1001] Slusha: ${'a'.repeat(3000)}` }],
                },
                {
                    role: 'assistant',
                    content: [{ type: 'text', text: `[m1002] Slusha: ${'b'.repeat(3000)}` }],
                },
                {
                    role: 'user',
                    content: [{ type: 'text', text: '[m2] Alice: slusha what did you just send?' }],
                },
            ]);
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
                    signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
                );
            };
            faux.setResponses([
                async () => {
                    await refreshed.promise;
                    return fauxAssistantMessage(
                        [fauxCodemodeCall('send_reply', { targetRef: 'm1', text: 'First reply' })],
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
                message: { ...message(2, 'deploying postgres', group, base + 60), from: bob },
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
                message: { ...message(5, 'postgres migration done', group, base + 180), from: bob },
            });
            await processUpdate({
                update_id: 6,
                message: { ...message(6, 'lunch plans', group, base + 240), from: user },
            });
            await processUpdate({
                update_id: 7,
                message: { ...message(7, 'pizza sounds good', group, base + 300), from: bob },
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

            expect(actions.history!(key, { aroundRef: 'm4' })).rejects.toThrow('not available');
            expect(actions.history!(key, { beforeRef: 'm4' })).rejects.toThrow('not available');
            expect(actions.history!(key, { aroundRef: 'm5', beforeRef: 'm6' })).rejects.toThrow(
                'cannot be combined',
            );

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
                    ...message(10, '/json', group),
                    from: { id: 43, is_bot: false, first_name: 'Bob', username: 'bob_dev' },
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
                    [fauxCodemodeCall('send_reply', { targetRef: 'm4', text: 'allowed reply' })],
                    { stopReason: 'toolUse' },
                ),
                fauxAssistantMessage('done'),
            ]);
            await processUpdate(update(4, 'slusha hi', group));
            expect(faux.state.callCount).toBe(2);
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
            expect(faux.state.callCount).toBe(2);

            // Disabling whitelist allows private chat again.
            await settings.apply({ scope: 'global' }, [{ key: 'whitelistEnabled', value: false }]);
            faux.setResponses([fauxAssistantMessage('done')]);
            await processUpdate(update(7, 'now allowed again', privateChat));
            expect(faux.state.callCount).toBe(3);
        });
    },
);
