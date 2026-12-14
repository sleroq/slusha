import { expect, test } from 'bun:test';
import { join } from 'node:path';
import {
    createModels,
    fauxAssistantMessage,
    fauxProvider,
    fauxToolCall,
    getCurrentSystemPrompt,
} from '@earendil-works/pi-ai';
import { and, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { Api } from 'grammy';
import type { ReactionType, Update } from 'grammy/types';
import postgres from 'postgres';
import { z } from 'zod';
import { createAgentSessions, PostgresStorage } from '../agent';
import { fauxCodemodeCall } from '../agent/codemode-fixture';
import { createBudgets, type BudgetLimits } from '../bot/budget';
import { createAgentActions, createConversationHandler } from '../bot/conversation';
import { searchHistory } from '../bot/history';
import { createDb } from '../db/client';
import { chats, chatStickers, events, optOuts, stickers } from '../db/schema';
import { createSettings } from '../settings';
import { createTelegramPreviews } from '../telegram/previews';
import { createTelegramTyping } from '../telegram/typing';
import {
    createStickerDescriber,
    createStickers,
    maxLearnedPerChat,
    type BuiltinSticker,
} from './index';

const databaseUrl = process.env.TEST_DATABASE_URL;
const alice = { id: 42, is_bot: false, first_name: 'Alice' } as const;
const bob = { id: 43, is_bot: false, first_name: 'Bob' } as const;
const charlie = { id: 44, is_bot: false, first_name: 'Charlie' } as const;
const privateChat = { id: 42, type: 'private', first_name: 'Alice' } as const;
const groupA = { id: -100, type: 'supergroup', title: 'Group A' } as const;
const groupB = { id: -200, type: 'supergroup', title: 'Group B' } as const;

// 1x1 opaque red PNG for real ffmpeg decoding via createTelegramPreviews.
const samplePng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
);

function stickerMessage(
    messageId: number,
    chat: NonNullable<Update['message']>['chat'],
    from: typeof alice | typeof bob | typeof charlie,
    fileUniqueId: string,
    fileId: string,
    extra?: { emoji?: string; set_name?: string },
): NonNullable<Update['message']> {
    return {
        message_id: messageId,
        date: Math.floor(Date.now() / 1000),
        chat,
        from,
        sticker: {
            file_id: fileId,
            file_unique_id: fileUniqueId,
            type: 'regular',
            width: 512,
            height: 512,
            is_animated: false,
            is_video: false,
            emoji: extra?.emoji,
            set_name: extra?.set_name,
        },
    };
}

function reactionUpdate(
    updateId: number,
    chat: NonNullable<Update['message_reaction']>['chat'],
    messageId: number,
    user: typeof alice | typeof bob | typeof charlie,
    oldReaction: ReactionType[],
    newReaction: ReactionType[],
): Update {
    return {
        update_id: updateId,
        message_reaction: {
            chat,
            message_id: messageId,
            user,
            date: Math.floor(Date.now() / 1000),
            old_reaction: oldReaction,
            new_reaction: newReaction,
        },
    };
}

async function withStickerApp(
    builtins: readonly BuiltinSticker[],
    run: (app: Awaited<ReturnType<typeof stickerAppFixture>>) => Promise<void>,
) {
    const app = await stickerAppFixture(builtins);
    try {
        await run(app);
    } finally {
        await app.close();
    }
}

async function stickerAppFixture(builtins: readonly BuiltinSticker[], limits: BudgetLimits = {}) {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');
    const schema = `stickers_test_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    const url = new URL(databaseUrl);
    url.searchParams.set('options', `-c search_path=${schema}`);
    const { db, sql, close } = createDb(url.toString());

    const fileServer = Bun.serve({
        port: 0,
        fetch() {
            return new Response(samplePng, { headers: { 'content-type': 'image/png' } });
        },
    });
    const telegramApiRoot = `http://127.0.0.1:${fileServer.port}`;

    let sessions: Awaited<ReturnType<typeof createAgentSessions>> | undefined;
    let stickerService: ReturnType<typeof createStickers> | undefined;
    try {
        await migrate(db, {
            migrationsFolder: join(import.meta.dir, '../db/migrations'),
            migrationsSchema: schema,
        });

        const getFileBody = z.object({ file_id: z.string() });
        const getStickerSetBody = z.object({ name: z.string() });
        const sendOptionsSchema = z.object({
            reply_parameters: z.object({ message_id: z.number() }).optional(),
            message_thread_id: z.number().optional(),
        });
        const sendStickerBody = sendOptionsSchema.extend({
            chat_id: z.number(),
            sticker: z.string(),
        });
        const sendMessageBody = sendOptionsSchema.extend({
            chat_id: z.number(),
            text: z.string(),
        });

        const sentMessages: {
            chatId: number;
            text: string;
            options: z.infer<typeof sendOptionsSchema>;
        }[] = [];
        const sentStickers: {
            messageId: number;
            chatId: number;
            fileId: string;
            options: z.infer<typeof sendOptionsSchema>;
        }[] = [];
        const fileUniqueByFileId = new Map<string, string>();
        let sendStickerError: { code: number; description: string } | undefined;
        let nextBotMessageId = 5000;

        const api = new Api('123:test', {
            fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
                const request = new Request(input, init);

                if (request.url.endsWith('/getFile')) {
                    const { file_id: fileId } = getFileBody.parse(await request.json());
                    return Response.json({
                        ok: true,
                        result: {
                            file_id: fileId,
                            file_unique_id: fileUniqueByFileId.get(fileId) ?? `uniq_${fileId}`,
                            file_path: `${fileId}.png`,
                        },
                    });
                }

                if (request.url.endsWith('/getStickerSet')) {
                    const { name } = getStickerSetBody.parse(await request.json());
                    return Response.json({
                        ok: true,
                        result: {
                            name,
                            title: name,
                            sticker_type: 'regular',
                            stickers: [
                                {
                                    file_id: `resolved_${name}_smug`,
                                    file_unique_id: 'uniq_builtin_smug',
                                    type: 'regular',
                                    width: 512,
                                    height: 512,
                                    is_animated: false,
                                    is_video: false,
                                    emoji: '😏',
                                    set_name: name,
                                },
                            ],
                        },
                    });
                }

                if (request.url.endsWith('/sendChatAction')) {
                    return Response.json({ ok: true, result: true });
                }

                if (request.url.endsWith('/sendSticker')) {
                    const {
                        chat_id: chatId,
                        sticker: fileId,
                        ...options
                    } = sendStickerBody.parse(await request.json());
                    if (sendStickerError) {
                        return Response.json({
                            ok: false,
                            error_code: sendStickerError.code,
                            description: sendStickerError.description,
                        });
                    }
                    const messageId = ++nextBotMessageId;
                    sentStickers.push({ messageId, chatId, fileId, options });
                    const uniqueId = fileUniqueByFileId.get(fileId) ?? `uniq_${fileId}`;
                    const result = {
                        message_id: messageId,
                        date: Math.floor(Date.now() / 1000),
                        chat: {
                            id: chatId,
                            type: chatId < 0 ? 'supergroup' : 'private',
                        },
                        from: { id: 99, is_bot: true, first_name: 'Slusha' },
                        sticker: {
                            file_id: fileId,
                            file_unique_id: uniqueId,
                            type: 'regular',
                            width: 512,
                            height: 512,
                            is_animated: false,
                            is_video: false,
                        },
                    };
                    return Response.json({
                        ok: true,
                        result: options.reply_parameters
                            ? {
                                  ...result,
                                  reply_to_message: {
                                      message_id: options.reply_parameters.message_id,
                                      date: Math.floor(Date.now() / 1000),
                                      chat: result.chat,
                                      from: alice,
                                      text: 'original',
                                  },
                              }
                            : result,
                    });
                }

                if (request.url.endsWith('/sendMessage')) {
                    const {
                        chat_id: chatId,
                        text,
                        ...options
                    } = sendMessageBody.parse(await request.json());
                    sentMessages.push({ chatId, text, options });
                    return Response.json({
                        ok: true,
                        result: {
                            message_id: ++nextBotMessageId,
                            date: Math.floor(Date.now() / 1000),
                            chat: {
                                id: chatId,
                                type: chatId < 0 ? 'supergroup' : 'private',
                            },
                            from: { id: 99, is_bot: true, first_name: 'Slusha' },
                            text,
                        },
                    });
                }

                throw new Error(`Unexpected Telegram request: ${request.url}`);
            },
        });

        const chatFaux = fauxProvider({
            provider: 'opencode-go',
            models: [
                { id: 'chat-text', input: ['text'] },
                { id: 'vision-desc', input: ['text', 'image'] },
            ],
        });
        const models = createModels();
        models.setProvider(chatFaux.provider);

        const settings = createSettings(db, {
            models: ['chat-text', 'vision-desc'],
            imageModels: ['vision-desc'],
            defaultModel: 'chat-text',
            defaultStickerDescriptionModel: 'vision-desc',
        });
        await settings.setOption({ scope: 'global' }, 'randomReplyProbability', 0);
        const previews = createTelegramPreviews({
            api,
            botToken: '123:test',
            telegramApiRoot,
        });
        const budgets = createBudgets(db, limits);
        const describe = createStickerDescriber({ models, settings, previews, budgets });
        const descriptionErrors: Error[] = [];
        let nowMs = Date.now();
        stickerService = createStickers({
            db,
            api,
            describe,
            builtins,
            onError: (error) => descriptionErrors.push(error),
            now: () => nowMs,
        });
        await stickerService.syncBuiltins();

        const typing = createTelegramTyping(api);
        const actions = createAgentActions({
            db,
            api,
            typing,
            settings,
            stickers: stickerService,
            async shell() {
                return 'ok';
            },
        });
        sessions = await createAgentSessions({
            storage: await PostgresStorage.open(sql),
            models,
            actions,
            availableStickers: (key) => stickerService!.palette(key.chatId),
        });
        const processUpdate = createConversationHandler({
            db,
            api,
            typing,
            botId: 99,
            botUsername: 'slusha_bot',
            botToken: '123:test',
            telegramApiRoot,
            settings,
            sessions,
            budgets,
            chatReplyDelayMs: 0,
            stickers: stickerService,
            imageModels: new Set(['vision-desc']),
            adminIds: [42],
            resetFiles: async () => {},
        });

        return {
            db,
            settings,
            budgets,
            describe,
            faux: chatFaux,
            stickers: stickerService,
            processUpdate,
            sentMessages,
            sentStickers,
            descriptionErrors,
            registerFileUnique: (fileId: string, uniqueId: string) =>
                fileUniqueByFileId.set(fileId, uniqueId),
            setSendStickerError: (error?: { code: number; description: string }) => {
                sendStickerError = error;
            },
            advanceTimeMs: (delta: number) => {
                nowMs += delta;
            },
            async close() {
                await stickerService?.close();
                await sessions?.close();
                await close();
                await fileServer.stop(true);
                await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
                await admin.end();
            },
        };
    } catch (error) {
        await stickerService?.close().catch(() => {});
        await sessions?.close().catch(() => {});
        await close();
        await fileServer.stop(true);
        await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
        await admin.end();
        throw error;
    }
}

test.skipIf(!databaseUrl)(
    'sticker vision spends the requesting user and chat budgets',
    async () => {
        const app = await stickerAppFixture([], { user: 2_000, chat: 2_000 });
        try {
            const account = { chatId: groupA.id, userId: bob.id };
            const target = { fileUniqueId: 'sticker-quota', fileId: 'file_quota', kind: 'static' };
            app.faux.setResponses([
                fauxAssistantMessage('{"ref":"quota_sticker","description":"A red square"}'),
            ]);

            expect((await app.describe(target, account)).status).toBe('ok');
            const remaining = await app.budgets.status(account.chatId, account.userId);
            expect(remaining.user).toBeLessThan(100);
            expect(remaining.chat).toBe(remaining.user);
            expect(await app.budgets.status(groupB.id, alice.id)).toEqual({ user: 100, chat: 100 });

            await app.budgets.recordStandalone(account.chatId, account.userId, {
                input: 2_000,
                output: 0,
                cacheRead: 0,
            });
            expect((await app.describe(target, account)).status).toBe('budget-exhausted');
            expect(app.faux.state.callCount).toBe(1);
        } finally {
            await app.close();
        }
    },
);

test.skipIf(!databaseUrl)(
    'stickers support built-ins, promotion without reactions, reinforcement, demotion, and chat isolation',
    async () => {
        await withStickerApp(
            [
                {
                    ref: 'smug_cat',
                    setName: 'BuiltinCatPack',
                    fileUniqueId: 'uniq_builtin_smug',
                    description: 'Smug cat squinting sideways; sarcastic disbelief',
                },
            ],
            async (app) => {
                app.registerFileUnique('resolved_BuiltinCatPack_smug', 'uniq_builtin_smug');
                app.registerFileUnique('file_frog', 'uniq_frog');

                // Built-in is immediately available in both private and group chats.
                expect((await app.stickers.palette(privateChat.id)).map((s) => s.ref)).toEqual([
                    'smug_cat',
                ]);
                expect((await app.stickers.palette(groupA.id)).map((s) => s.ref)).toEqual([
                    'smug_cat',
                ]);

                // 1st use of group sticker: not promoted, no vision call.
                await app.processUpdate({
                    update_id: 1,
                    message: stickerMessage(10, groupA, alice, 'uniq_frog', 'file_frog', {
                        emoji: '🐸',
                        set_name: 'FrogPack',
                    }),
                });
                await app.stickers.waitForIdle();
                expect(app.faux.state.callCount).toBe(0);
                expect((await app.stickers.palette(groupA.id)).map((s) => s.ref)).toEqual([
                    'smug_cat',
                ]);

                // 2nd use with no likes: promote and describe.
                app.faux.setResponses([
                    fauxAssistantMessage(
                        JSON.stringify({
                            ref: 'laughing_frog',
                            description: 'Frog laughing hysterically; mocking or amused',
                        }),
                    ),
                ]);
                await app.processUpdate({
                    update_id: 2,
                    message: stickerMessage(11, groupA, bob, 'uniq_frog', 'file_frog', {
                        emoji: '🐸',
                        set_name: 'FrogPack',
                    }),
                });
                await app.stickers.waitForIdle();
                expect(app.descriptionErrors).toEqual([]);
                expect(app.faux.state.callCount).toBe(1);
                expect((await app.stickers.palette(groupA.id)).map((s) => s.ref)).toEqual([
                    'smug_cat',
                    'laughing_frog',
                ]);

                // Chat isolation: Group B and private chat only see built-ins.
                expect((await app.stickers.palette(groupB.id)).map((s) => s.ref)).toEqual([
                    'smug_cat',
                ]);
                expect((await app.stickers.palette(privateChat.id)).map((s) => s.ref)).toEqual([
                    'smug_cat',
                ]);

                // Agent in Group A sees palette in prompt and replies with learned sticker by ref.
                let groupAPrompt = '';
                app.faux.setResponses([
                    (context) => {
                        groupAPrompt = getCurrentSystemPrompt(context.messages) ?? '';
                        return fauxAssistantMessage(
                            [
                                fauxCodemodeCall('send_sticker', {
                                    ref: 'laughing_frog',
                                    targetRef: 'm12',
                                }),
                            ],
                            { stopReason: 'toolUse' },
                        );
                    },
                    fauxAssistantMessage(''),
                ]);
                await app.processUpdate({
                    update_id: 5,
                    message: {
                        message_id: 12,
                        date: Math.floor(Date.now() / 1000),
                        chat: groupA,
                        from: alice,
                        text: 'Слюша, что думаешь?',
                    },
                });
                expect(groupAPrompt).toContain(
                    '- smug_cat: Smug cat squinting sideways; sarcastic disbelief',
                );
                expect(groupAPrompt).toContain(
                    '- laughing_frog: Frog laughing hysterically; mocking or amused',
                );
                expect(app.sentStickers).toHaveLength(1);
                expect(app.sentStickers[0]).toMatchObject({
                    chatId: groupA.id,
                    fileId: 'file_frog',
                    options: { reply_parameters: { message_id: 12 } },
                });
                const firstBotStickerMsgId = app.sentStickers[0]!.messageId;

                // Delivery recorded in events as bot_message.
                const [botEvent] = await app.db
                    .select()
                    .from(events)
                    .where(
                        and(
                            eq(events.chatId, groupA.id),
                            eq(events.messageId, firstBotStickerMsgId),
                        ),
                    );
                expect(botEvent?.kind).toBe('bot_message');

                // Bot-sent sticker appears in tools.history with its ref and description.
                const historyOutput = await searchHistory(
                    app.db,
                    { chatId: groupA.id, topicId: 0 },
                    { limit: 10 },
                );
                expect(historyOutput).toContain(
                    `[m${firstBotStickerMsgId}] Slusha (reply to m12): [sticker: laughing_frog — Frog laughing hysterically; mocking or amused]`,
                );

                // The live session retains the tool call without replaying the delivery as a duplicate assistant turn.
                let nextTurnAssistantTexts: string[] = [];
                app.faux.setResponses([
                    (context) => {
                        nextTurnAssistantTexts = context.messages
                            .filter((msg) => msg.role === 'assistant')
                            .flatMap((msg) =>
                                typeof msg.content === 'string'
                                    ? [msg.content]
                                    : msg.content
                                          .filter((block) => block.type === 'text')
                                          .map((block) => block.text),
                            );
                        return fauxAssistantMessage('');
                    },
                ]);
                await app.processUpdate({
                    update_id: 55,
                    message: {
                        message_id: 13,
                        date: Math.floor(Date.now() / 1000),
                        chat: groupA,
                        from: alice,
                        text: 'Слюша, ты что отправила?',
                    },
                });
                expect(
                    nextTurnAssistantTexts.some((text) =>
                        text.includes(
                            `[m${firstBotStickerMsgId}] Slusha (reply to m12): [sticker: laughing_frog — Frog laughing hysterically; mocking or amused]`,
                        ),
                    ),
                ).toBe(false);

                // Group B cannot send Group A's learned sticker ref.
                app.faux.setResponses([
                    fauxAssistantMessage(
                        [fauxCodemodeCall('send_sticker', { ref: 'laughing_frog' })],
                        { stopReason: 'toolUse' },
                    ),
                    fauxAssistantMessage([fauxCodemodeCall('send_sticker', { ref: 'smug_cat' })], {
                        stopReason: 'toolUse',
                    }),
                    fauxAssistantMessage(''),
                ]);
                await app.processUpdate({
                    update_id: 6,
                    message: {
                        message_id: 20,
                        date: Math.floor(Date.now() / 1000),
                        chat: groupB,
                        from: alice,
                        text: 'Слюша, стикер!',
                    },
                });
                expect(app.sentStickers).toHaveLength(2);
                expect(app.sentStickers[1]).toMatchObject({
                    chatId: groupB.id,
                    fileId: 'resolved_BuiltinCatPack_smug',
                });

                // Only Bob's reaction on Alice's sticker counts; Alice's self-like is ignored.
                await app.processUpdate(
                    reactionUpdate(3, groupA, 10, alice, [], [{ type: 'emoji', emoji: '🔥' }]),
                );
                await app.processUpdate(
                    reactionUpdate(4, groupA, 10, bob, [], [{ type: 'emoji', emoji: '🔥' }]),
                );

                // Reinforcement: Bob likes the sticker Slusha sent in Group A -> resets streak & boosts botLikeCount.
                await app.stickers.recordBotSend(groupA.id, 'uniq_frog'); // streak becomes 2
                await app.processUpdate(
                    reactionUpdate(
                        7,
                        groupA,
                        firstBotStickerMsgId,
                        bob,
                        [],
                        [{ type: 'emoji', emoji: '🤣' }],
                    ),
                );
                const [reinforced] = await app.db
                    .select()
                    .from(chatStickers)
                    .where(
                        and(
                            eq(chatStickers.chatId, groupA.id),
                            eq(chatStickers.fileUniqueId, 'uniq_frog'),
                        ),
                    );
                expect(reinforced).toMatchObject({
                    likeCount: 2,
                    botLikeCount: 1,
                    botUnlikedStreak: 0,
                });

                // Demotion on 3 consecutive unliked bot sends:
                await app.stickers.recordBotSend(groupA.id, 'uniq_frog'); // streak 1
                await app.stickers.recordBotSend(groupA.id, 'uniq_frog'); // streak 2
                expect((await app.stickers.palette(groupA.id)).map((s) => s.ref)).toContain(
                    'laughing_frog',
                );
                await app.stickers.recordBotSend(groupA.id, 'uniq_frog'); // streak 3 -> demoted!
                expect((await app.stickers.palette(groupA.id)).map((s) => s.ref)).toEqual([
                    'smug_cat',
                ]);

                // A new positive reaction revives it:
                await app.processUpdate(
                    reactionUpdate(
                        8,
                        groupA,
                        firstBotStickerMsgId,
                        charlie,
                        [],
                        [{ type: 'emoji', emoji: '👍' }],
                    ),
                );
                expect((await app.stickers.palette(groupA.id)).map((s) => s.ref)).toContain(
                    'laughing_frog',
                );

                // A zero net reaction score does not remove a sticker from the palette.
                // Currently likeCount is 3 (Bob on msg 10, Bob on bot msg, Charlie on bot msg).
                await app.processUpdate(
                    reactionUpdate(
                        9,
                        groupA,
                        10,
                        bob,
                        [{ type: 'emoji', emoji: '🔥' }],
                        [{ type: 'emoji', emoji: '👎' }],
                    ),
                ); // delta -2 -> likeCount = 1
                await app.processUpdate(
                    reactionUpdate(
                        10,
                        groupA,
                        firstBotStickerMsgId,
                        bob,
                        [{ type: 'emoji', emoji: '🤣' }],
                        [],
                    ),
                ); // delta -1 -> likeCount = 0
                expect((await app.stickers.palette(groupA.id)).map((s) => s.ref)).toEqual([
                    'smug_cat',
                    'laughing_frog',
                ]);
            },
        );
    },
);

test.skipIf(!databaseUrl)(
    'stickers cap learned pool at 25, respect opt-outs, and do not block chat text on sticker rights errors',
    async () => {
        await withStickerApp(
            [
                {
                    ref: 'builtin_a',
                    fileId: 'file_ba',
                    fileUniqueId: 'uniq_ba',
                    description: 'Built-in sticker A',
                },
                {
                    ref: 'builtin_b',
                    fileId: 'file_bb',
                    fileUniqueId: 'uniq_bb',
                    description: 'Built-in sticker B',
                },
            ],
            async (app) => {
                // Seed 28 promoted learned stickers in Group A with distinct scores.
                const now = new Date();
                for (let i = 1; i <= 28; i++) {
                    const num = String(i).padStart(2, '0');
                    const uniq = `uniq_learned_${num}`;
                    await app.db.insert(stickers).values({
                        fileUniqueId: uniq,
                        fileId: `file_learned_${num}`,
                        ref: `learned_${num}`,
                        kind: 'static',
                        description: `Learned sticker ${num}`,
                        builtin: false,
                        createdAt: now,
                        updatedAt: now,
                    });
                    await app.db.insert(chatStickers).values({
                        chatId: groupA.id,
                        fileUniqueId: uniq,
                        useCount: i <= 3 ? 4 : 2,
                        likeCount: i <= 3 ? i - 2 : 2,
                        botLikeCount: i === 28 ? 5 : 0,
                        botUnlikedStreak: 0,
                        firstUsedAt: now,
                        lastUsedAt: now,
                        lastLikedAt: now,
                    });
                }

                const active = await app.stickers.palette(groupA.id);
                const builtins = active.filter((item) => item.builtin);
                const learned = active.filter((item) => !item.builtin);
                expect(builtins.map((s) => s.ref)).toEqual(['builtin_a', 'builtin_b']);
                expect(learned).toHaveLength(maxLearnedPerChat);
                // Reactions outweigh the extra uses of learned_01..03 at the 25 cap.
                expect(learned.some((s) => s.ref === 'learned_01')).toBe(false);
                expect(learned.some((s) => s.ref === 'learned_03')).toBe(false);
                expect(learned.some((s) => s.ref === 'learned_04')).toBe(true);
                expect(learned.some((s) => s.ref === 'learned_28')).toBe(true);
                // Learned refs are sorted deterministically by ref for prompt cache stability.
                expect(learned.map((s) => s.ref)).toEqual(
                    learned.map((s) => s.ref).toSorted((a, b) => a.localeCompare(b)),
                );

                // Opted-out user stickers are not recorded.
                await app.db.insert(optOuts).values({ chatId: groupB.id, userId: alice.id });
                await app.processUpdate({
                    update_id: 100,
                    message: stickerMessage(50, groupB, alice, 'uniq_secret', 'file_secret'),
                });
                const secretRows = await app.db
                    .select()
                    .from(chatStickers)
                    .where(eq(chatStickers.fileUniqueId, 'uniq_secret'));
                expect(secretRows).toHaveLength(0);

                // Sticker-forbidden rights error returns tool error without marking chat sendBlocked.
                app.setSendStickerError({
                    code: 400,
                    description: 'Bad Request: not enough rights to send stickers to the chat',
                });
                app.faux.setResponses([
                    fauxAssistantMessage(
                        [
                            fauxToolCall('codemode', {
                                code: 'try { await tools.send_sticker({ ref: "builtin_a" }); } catch (e) { await tools.send_reply({ text: "Fallback: " + e.message }); }',
                            }),
                        ],
                        { stopReason: 'toolUse' },
                    ),
                    fauxAssistantMessage(''),
                ]);
                await app.processUpdate({
                    update_id: 101,
                    message: {
                        message_id: 51,
                        date: Math.floor(Date.now() / 1000),
                        chat: groupB,
                        from: bob,
                        text: 'Слюша, кинь стикер',
                    },
                });
                expect(app.sentMessages).toHaveLength(1);
                expect(app.sentMessages[0]!.text).toContain(
                    'Stickers are not allowed in this chat',
                );
                const [chatRow] = await app.db
                    .select({ sendBlocked: chats.sendBlocked })
                    .from(chats)
                    .where(eq(chats.id, groupB.id));
                expect(chatRow?.sendBlocked).toBe(false);
            },
        );
    },
);
