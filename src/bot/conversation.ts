import { and, desc, eq, inArray, or } from 'drizzle-orm';
import type { Api } from 'grammy';
import type { BusinessConnection, BusinessMessagesDeleted, Message, Update } from 'grammy/types';
import type { AgentSessions } from '../agent';
import type { Reminder } from '../agent/reminders';
import type { Transcribe } from '../agent/transcribe';
import type { Characters } from '../characters';
import type { Db } from '../db/client';
import { chats, events } from '../db/schema';
import type { Settings } from '../settings';
import type { Stickers } from '../stickers';
import { callbackChatId, createCharacterHandler } from '../telegram/character';
import { createTelegramChatContext } from '../telegram/chat-context';
import { chatUpdate, membershipSendBlocked } from '../telegram/chat-events';
import { createTelegramDelivery, PermanentTelegramError } from '../telegram/delivery';
import { createTelegramPreviews } from '../telegram/previews';
import type { TelegramTyping } from '../telegram/typing';
import { t } from '../i18n';
import { canDeliverGroupReminder } from './actions';
import type { Budgets } from './budget';
import {
    ensureBusinessChat,
    ensureBusinessConnection,
    findBusinessChat,
    findBusinessChatByPeer,
    isBusinessChatId,
    saveBusinessConnection,
} from './business';
import { createCommandHandler, type CommandHandlerDeps } from './commands';
import { createContext } from './context';
import {
    commandName,
    isCommand,
    isOptedOut,
    messageTopicId,
    rememberChatEvent,
    rememberMessage,
    rememberReaction,
    rememberReminder,
    savedEvent,
} from './events';
import { createReplyScheduler } from './pending-replies';
import { createTurn } from './turn';

type Options = {
    db: Db;
    api: Api;
    typing: TelegramTyping;
    botId: number;
    botUsername: string;
    botToken: string;
    creatorId?: number;
    telegramApiRoot?: string;
    settings: Settings;
    sessions: AgentSessions;
    transcribe?: Transcribe;
    budgets: Budgets;
    characters?: Characters;
    stickers?: Stickers;
    imageModels: ReadonlySet<string>;
    resetFiles(chatId: number): Promise<void>;
    adminIds: readonly number[];
    webAppUrl?: string;
    lookupTrace?: CommandHandlerDeps['lookupTrace'];
    groupReplyAgeMs?: number;
    linkReaderEnabled?: boolean;
    waitForRecovery?: (chatId: number, topicId?: number) => Promise<void>;
    delivery?: ReturnType<typeof createTelegramDelivery>;
    previews?: ReturnType<typeof createTelegramPreviews>;
};

export function createConversationHandler(options: Options) {
    const { db, api, settings, sessions } = options;
    const delivery = options.delivery ?? createTelegramDelivery(db, api);
    const characterHandler = createCharacterHandler({ ...options, delivery });
    const chatContext = createTelegramChatContext(db, api);
    const previews = options.previews ?? createTelegramPreviews(options);
    const context = createContext({ ...options, previews });
    const { ensureCursor, resetConversation } = context;
    const turn = createTurn({ ...options, delivery, chatContext, context });
    const { runEvent, runBusinessReply } = turn;
    const { scheduleChatReply, scheduleBusinessReply, processDueReply, startPendingReplies } =
        createReplyScheduler({ ...options, turn, ensureCursor, inChatLane });
    const { handleCommand, handleJson, handleTrace } = createCommandHandler({
        db,
        delivery,
        settings,
        sessions,
        budgets: options.budgets,
        characters: options.characters,
        characterHandler,
        adminIds: options.adminIds,
        botUsername: options.botUsername,
        lookupTrace: options.lookupTrace,
        webAppUrl: options.webAppUrl,
        resetFiles: (chatId) => options.resetFiles(chatId),
        ensureCursor,
        resetConversation,
    });

    async function handleMessage(updateId: number, message: Message, kind: 'message' | 'edit') {
        const chatAllowed = await settings.isChatAllowed(message.chat.id);
        if (!chatAllowed) {
            const userId = message.from?.id;
            const name =
                kind === 'message' && isCommand(message, options.botUsername)
                    ? commandName(message, options.botUsername)
                    : undefined;
            const allowedCommand =
                userId !== undefined &&
                options.adminIds.includes(userId) &&
                name === '/start' &&
                message.chat.type === 'private';
            if (!allowedCommand) return;
        }

        const remembered = await rememberMessage(db, updateId, message, kind);
        if (!remembered) throw new Error('Could not persist Telegram message');
        const { event, inserted } = remembered;
        if (kind === 'edit') return;
        if (inserted && !event.optedOut && message.sticker && !message.from?.is_bot) {
            await options.stickers?.observeMessage(message);
        }
        if (message.chat.type === 'channel') return;
        if (isCommand(message, options.botUsername)) return handleCommand(message, event);

        await scheduleChatReply(event, message);
    }

    const tails = new Map<string, Promise<unknown>>();
    async function process(update: Update) {
        if (update.inline_query) {
            const match = /^@(-?\d+)(?:\s|$)/.exec(update.inline_query.query.trim());
            const targetChat = match ? Number(match[1]) : undefined;
            if (targetChat !== undefined && !(await settings.isChatAllowed(targetChat))) return;
            if (
                targetChat === undefined &&
                !(await settings.isChatAllowed(update.inline_query.from.id)) &&
                !options.adminIds.includes(update.inline_query.from.id)
            )
                return;
            return characterHandler.inline(update.inline_query);
        }

        if (update.callback_query) {
            const targetChat = callbackChatId(update.callback_query.data);
            if (targetChat !== undefined && !(await settings.isChatAllowed(targetChat))) return;
            return characterHandler.callback(update.callback_query);
        }

        const message = update.message ?? update.channel_post;
        if (message) return handleMessage(update.update_id, message, 'message');
        const edit = update.edited_message ?? update.edited_channel_post;
        if (edit) return handleMessage(update.update_id, edit, 'edit');

        if (update.my_chat_member) {
            const { chat, new_chat_member } = update.my_chat_member;
            const values = {
                type: chat.type,
                info: chat,
                sendBlocked: membershipSendBlocked(new_chat_member),
            };
            await db
                .insert(chats)
                .values({ id: chat.id, ...values })
                .onConflictDoUpdate({
                    target: chats.id,
                    set: values,
                });
        }
        const chatEvent = chatUpdate(update);
        if (chatEvent && (await settings.isChatAllowed(chatEvent.chat.id))) {
            await rememberChatEvent(db, update.update_id, chatEvent.chat.id, chatEvent);
            if (update.my_chat_member) await chatContext.joined(update.my_chat_member);
        }

        if (update.message_reaction) {
            if (!(await settings.isChatAllowed(update.message_reaction.chat.id))) return;
            const inserted = await rememberReaction(db, update.update_id, update.message_reaction);
            if (inserted && options.stickers && !update.message_reaction.user?.is_bot) {
                const reaction = update.message_reaction;
                const userOptedOut =
                    reaction.user !== undefined &&
                    (await isOptedOut(db, reaction.chat.id, reaction.user.id));
                if (!userOptedOut) {
                    const [target] = await db
                        .select()
                        .from(events)
                        .where(
                            and(
                                eq(events.chatId, reaction.chat.id),
                                eq(events.messageId, reaction.message_id),
                                or(eq(events.kind, 'message'), eq(events.kind, 'bot_message')),
                            ),
                        )
                        .orderBy(desc(events.id))
                        .limit(1);
                    if (target) await options.stickers.observeReaction(reaction, target);
                }
            }
        }
    }

    async function inChatLane(chatId: number, work: () => Promise<void>, topicId?: number) {
        const lane = `${chatId}:${topicId ?? 0}`;
        const result = (tails.get(lane) ?? Promise.resolve()).then(async () => {
            await options.waitForRecovery?.(chatId, topicId);
            await work();
        });
        const tail = result.catch(() => {});
        tails.set(lane, tail);
        try {
            await result;
        } finally {
            if (tails.get(lane) === tail) tails.delete(lane);
        }
    }

    async function handleBusinessConnection(connection: BusinessConnection) {
        const { previous, current } = await saveBusinessConnection(db, connection);
        if (!(await settings.isChatAllowed(current.userChatId))) return;

        let noticeKey: string | undefined;
        if (current.isEnabled && !previous?.isEnabled) {
            noticeKey = current.canReply ? 'business-connected' : 'business-connected-no-reply';
        } else if (
            current.isEnabled &&
            previous?.isEnabled &&
            previous.canReply !== current.canReply
        ) {
            noticeKey = current.canReply ? 'business-reply-enabled' : 'business-reply-disabled';
        } else if (!current.isEnabled && previous?.isEnabled) {
            noticeKey = 'business-disconnected';
        }
        if (!noticeKey) return;

        const { locale } = await settings.resolve(current.userChatId, current.userId);
        try {
            await delivery.send(current.userChatId, t(locale, noticeKey));
        } catch (error) {
            if (!(error instanceof PermanentTelegramError)) throw error;
        }
    }

    async function handleBusinessMessage(
        updateId: number,
        message: Message,
        kind: 'message' | 'edit',
    ) {
        const connectionId = message.business_connection_id;
        if (!connectionId) return;

        let connection: Awaited<ReturnType<typeof ensureBusinessConnection>>;
        try {
            connection = await ensureBusinessConnection(db, api, connectionId);
        } catch (error) {
            if (error instanceof PermanentTelegramError) return;
            throw error;
        }
        if (!(await settings.isChatAllowed(connection.userChatId))) return;

        const businessChat = await ensureBusinessChat(db, connection, message.chat.id);
        const storageChatId = businessChat.chatId;

        await inChatLane(storageChatId, async () => {
            if (kind === 'message' && message.sender_business_bot?.id === options.botId) {
                const [existing] = await db
                    .select({ id: events.id })
                    .from(events)
                    .where(
                        and(
                            eq(events.chatId, storageChatId),
                            eq(events.topicId, 0),
                            eq(events.messageId, message.message_id),
                            eq(events.kind, 'bot_message'),
                        ),
                    )
                    .limit(1);
                if (existing) return;
            }

            const remembered = await rememberMessage(db, updateId, message, kind, {
                chatId: storageChatId,
                chatType: 'business',
            });
            if (!remembered) throw new Error('Could not persist Telegram business message');
            if (kind === 'message')
                await scheduleBusinessReply(remembered.event, message, connection.userId);
        });
    }

    async function handleDeletedBusinessMessages(
        updateId: number,
        deleted: BusinessMessagesDeleted,
    ) {
        if (deleted.message_ids.length === 0) return;
        const businessChat = await findBusinessChatByPeer(
            db,
            deleted.business_connection_id,
            deleted.chat.id,
        );
        if (!businessChat) return;

        const key = { chatId: businessChat.chatId, topicId: 0 };
        await inChatLane(businessChat.chatId, async () => {
            const matched = await db
                .select({ id: events.id })
                .from(events)
                .where(
                    and(
                        eq(events.chatId, key.chatId),
                        eq(events.topicId, key.topicId),
                        inArray(events.messageId, deleted.message_ids),
                    ),
                );
            const ids = matched.map((row) => row.id);
            if (ids.length > 0) {
                await sessions.redact(key, ids, `deleted:${updateId}`);
                await db.delete(events).where(inArray(events.id, ids));
            }
            const count = deleted.message_ids.length;
            await rememberChatEvent(db, updateId, key.chatId, {
                date: Math.floor(Date.now() / 1000),
                text: count === 1 ? 'A message was deleted' : `${count} messages were deleted`,
            });
        });
    }

    async function processReminder(
        reminder: Reminder,
        claim: () => Promise<boolean>,
        signal: AbortSignal,
    ) {
        await inChatLane(reminder.chatId, async () => {
            if (signal.aborted) return;

            if (isBusinessChatId(reminder.chatId)) {
                const business = await findBusinessChat(db, reminder.chatId);
                if (
                    !business?.isEnabled ||
                    !business.canReply ||
                    !(await settings.isChatAllowed(business.ownerChatId))
                )
                    return;
                if (!(await claim())) return;
                const event = await rememberReminder(db, reminder);
                const key = { chatId: event.chatId, topicId: event.topicId };
                const cursor = await ensureCursor(key);
                if (cursor.contextEventId >= event.id) return;
                const effective = await settings.resolve(
                    business.ownerChatId,
                    business.ownerUserId,
                );
                try {
                    await runBusinessReply(event, business, effective);
                } catch (error) {
                    if (!(error instanceof PermanentTelegramError)) throw error;
                    console.error(
                        'Permanent Telegram business reminder failure',
                        error.telegramError,
                    );
                }
                return;
            }

            if (
                !(await settings.isChatAllowed(reminder.chatId)) ||
                (await isOptedOut(db, reminder.chatId, reminder.userId)) ||
                (reminder.originChatId !== undefined &&
                    !(await canDeliverGroupReminder(
                        db,
                        settings,
                        reminder.originChatId,
                        reminder.userId,
                    )))
            )
                return;
            if (!(await claim())) return;
            const event = await rememberReminder(db, reminder);
            const key = { chatId: event.chatId, topicId: event.topicId };
            const cursor = await ensureCursor(key);
            if (cursor.contextEventId >= event.id) return;
            const effective = await settings.resolve(key.chatId, reminder.userId);
            const character = await options.characters?.get(key.chatId);
            await runEvent({
                event,
                userId: reminder.userId,
                reason: 'private',
                effective,
                character,
            });
        });
    }

    async function processUpdate(update: Update) {
        // Ephemeral replies expire after 15 seconds; don't wait for generation or recovery.
        if (update.message) {
            const name = commandName(update.message, options.botUsername);
            if (name === '/trace') return handleTrace(update.message);
            if (name === '/json') return handleJson(update.message, update.update_id);
            if (update.message.ephemeral_message_id !== undefined) return;
        }

        if (update.business_connection) {
            const connection = update.business_connection;
            return inChatLane(connection.user_chat_id, () => handleBusinessConnection(connection));
        }

        if (update.deleted_business_messages) {
            return handleDeletedBusinessMessages(
                update.update_id,
                update.deleted_business_messages,
            );
        }

        const business = update.business_message ?? update.edited_business_message;
        try {
            if (business)
                return await handleBusinessMessage(
                    update.update_id,
                    business,
                    update.business_message ? 'message' : 'edit',
                );
            const chatId =
                callbackChatId(update.callback_query?.data) ??
                update.message?.chat.id ??
                update.edited_message?.chat.id ??
                update.channel_post?.chat.id ??
                update.edited_channel_post?.chat.id ??
                update.message_reaction?.chat.id ??
                update.message_reaction_count?.chat.id ??
                update.my_chat_member?.chat.id ??
                update.chat_member?.chat.id;
            if (chatId === undefined) return process(update);
            const message = update.message ?? update.edited_message;
            const topicId = message ? await messageTopicId(db, message) : undefined;
            await inChatLane(chatId, () => process(update), topicId);
        } catch (error) {
            if (
                !(error instanceof PermanentTelegramError) ||
                !(await savedEvent(db, update.update_id))
            )
                throw error;
            console.error('Permanent Telegram request failure', error.telegramError);
        }
    }
    return Object.assign(processUpdate, { processReminder, processDueReply, startPendingReplies });
}
