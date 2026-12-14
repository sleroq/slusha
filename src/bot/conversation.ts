import { and, desc, eq, gt, gte, inArray, lt, ne, or } from 'drizzle-orm';
import type { Api } from 'grammy';
import type { BusinessConnection, BusinessMessagesDeleted, Message, Update } from 'grammy/types';
import { z } from 'zod';
import {
    maxGroupAttachments,
    type AgentActions,
    type AgentEvent,
    type AgentKey,
    type AgentSessions,
} from '../agent';
import type { Reminder } from '../agent/reminders';
import type { Characters } from '../characters';
import type { Db } from '../db/client';
import { chats, conversations, events } from '../db/schema';
import type { LinkReadOptions } from '../link-reader/client';
import { t } from '../i18n';
import { maxHistoryRebuildEvents, type Settings } from '../settings';
import type { Stickers } from '../stickers';
import { traceDeliveredReplies } from '../telemetry/chat';
import { callbackChatId, createCharacterHandler } from '../telegram/character';
import { createTelegramChatContext } from '../telegram/chat-context';
import { chatUpdate, membershipSendBlocked } from '../telegram/chat-events';
import {
    createTelegramDelivery,
    PermanentTelegramError,
    telegramThreadOptions,
} from '../telegram/delivery';
import { hasMessageContent, previewSources, type PreviewSource } from '../telegram/messages';
import { createTelegramPreviews } from '../telegram/previews';
import type { TelegramTyping } from '../telegram/typing';
import type { Budgets } from './budget';
import {
    ensureBusinessChat,
    ensureBusinessConnection,
    findBusinessChat,
    findBusinessChatByPeer,
    findBusinessOwnerLabel,
    formatPersonLabel,
    handBackBusinessChat,
    isBusinessChatId,
    markSecretaryActivity,
    saveBusinessConnection,
    setBusinessReply,
    type ResolvedBusinessChat,
} from './business';
import { createCommandHandler, type CommandHandlerDeps } from './commands';
import {
    canDirectMessage,
    commandName,
    contextCandidates,
    eligibleAtRotation,
    eventRequestId,
    eventStickerIds,
    formatEvent,
    formatEventWithReply,
    groupDirectMessageRecipient,
    hiddenEditedMessage,
    isCommand,
    isOptedOut,
    messageRef,
    messageTopicId,
    pendingEvent,
    rememberChatEvent,
    rememberMessage,
    rememberReaction,
    rememberReminder,
    requestsDirectMessage,
    resolveVisibleMessage,
    savedEvent,
    storedMessage,
    storedReminder,
    visibleEvents,
    visibleReplySources,
    type Event,
} from './events';
import { searchHistory } from './history';
import { requestedLinks } from './link-requests';
import { findPendingChatReply, setPendingChatReply, startReplyWorker } from './pending-replies';
import { buildInstructions } from './prompts';
import { replyInactivityMs, replyReason } from './reply-policy';
import { recordReplyTraces } from './reply-traces';

const groupAnonymousBotId = 1087968824;
const defaultGroupReplyAgeMs = 15 * 60 * 1000;
const defaultChatReplyDelayMs = 10_000;
const budgetNoticeCooldownMs = 5 * 60 * 1000;
const maxHistoryCandidates = 200;
const characterReminderInterval = 70;

const reactionEmoji = z.enum([
    '❤',
    '👍',
    '👎',
    '🔥',
    '🥰',
    '😁',
    '🤔',
    '🤯',
    '😢',
    '🎉',
    '🤮',
    '💩',
    '🤡',
    '🥱',
    '🐳',
    '❤‍🔥',
    '💯',
    '🏆',
    '💔',
    '🍓',
    '💋',
    '🖕',
    '😴',
    '😭',
    '🤓',
    '😨',
    '🫡',
    '💅',
    '💊',
    '😎',
    '😡',
]);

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
    budgets: Budgets;
    characters?: Characters;
    stickers?: Stickers;
    imageModels: ReadonlySet<string>;
    resetFiles(chatId: number): Promise<void>;
    adminIds: readonly number[];
    webAppUrl?: string;
    lookupTrace?: CommandHandlerDeps['lookupTrace'];
    groupReplyAgeMs?: number;
    chatReplyDelayMs?: number;
    linkReaderEnabled?: boolean;
    waitForRecovery?: (chatId: number, topicId?: number) => Promise<void>;
    delivery?: ReturnType<typeof createTelegramDelivery>;
    previews?: ReturnType<typeof createTelegramPreviews>;
};

async function canDeliverGroupReminder(
    db: Db,
    settings: Settings,
    originChatId: number,
    userId: number,
) {
    return (
        (await settings.isChatAllowed(originChatId)) &&
        !(await isOptedOut(db, originChatId, userId)) &&
        (await canDirectMessage(db, settings, userId))
    );
}

async function rememberDelivery(db: Db, destination: AgentKey, message: Message, traceId?: string) {
    await db.transaction(async (tx) => {
        await tx.insert(events).values({
            ...destination,
            messageId: message.message_id,
            userId: message.from?.id,
            kind: 'bot_message',
            payload: message,
            occurredAt: new Date(message.date * 1000),
            optedOut: false,
        });
        await recordReplyTraces(tx, destination.chatId, [message.message_id], traceId);
        if (isBusinessChatId(destination.chatId)) {
            await markSecretaryActivity(tx, destination.chatId, new Date(message.date * 1000));
        }
    });
}

type BusinessTurnContext = {
    connectionId: string;
    ownerUserId: number;
    ownerChatId: number;
    peerChatId: number;
    canReadMessages?: boolean;
    ownerLabel: string;
    peerLabel: string;
};

const storedReplyMessage = z.object({
    is_topic_message: z.boolean().optional(),
    chat: z.discriminatedUnion('type', [
        z.object({ type: z.literal('private'), id: z.number(), first_name: z.string() }),
        z.object({ type: z.literal('group'), id: z.number(), title: z.string() }),
        z.object({
            type: z.literal('supergroup'),
            id: z.number(),
            title: z.string(),
            username: z.string().optional(),
            is_forum: z.literal(true).optional(),
        }),
    ]),
});

const storedChatPeer = z.object({
    first_name: z.string().optional(),
    last_name: z.string().optional(),
    username: z.string().optional(),
});

async function resolveDeliveryTarget(
    db: Db,
    settings: Settings,
    key: AgentKey,
    input: { dm?: boolean; targetRef?: string },
) {
    if (isBusinessChatId(key.chatId)) {
        if (input.dm)
            throw new Error('Private requester messages are not supported in business chats');
        const business = await findBusinessChat(db, key.chatId);
        if (!business?.isEnabled || !business.canReply)
            throw new Error('Business connection is no longer active or cannot reply');
        if (!(await settings.isChatAllowed(business.ownerChatId)))
            throw new Error('Business account is not allowed');
        const sendOptions: Pick<
            NonNullable<Parameters<Api['sendMessage']>[2]>,
            'business_connection_id' | 'message_thread_id' | 'reply_parameters'
        > = { business_connection_id: business.connectionId };
        if (input.targetRef !== undefined) {
            const messageId = await resolveVisibleMessage(db, key, input.targetRef);
            sendOptions.reply_parameters = { message_id: messageId };
        }
        return {
            destination: key,
            telegramChatId: business.peerChatId,
            directMessage: false,
            sendOptions,
        };
    }

    const pending = await pendingEvent(db, key);
    const directMessage =
        Boolean(input.dm) ||
        Boolean(
            pending && requestsDirectMessage(pending.trigger ?? pending.event, pending.chatType),
        );
    const reminder =
        pending?.event.kind === 'reminder'
            ? storedReminder.parse(pending.event.payload)
            : undefined;
    let destination = key;
    const sendOptions: Pick<
        NonNullable<Parameters<Api['sendMessage']>[2]>,
        'business_connection_id' | 'message_thread_id' | 'reply_parameters'
    > = {};
    if (directMessage) {
        const userId = pending && (await groupDirectMessageRecipient(db, settings, pending));
        if (userId === undefined) throw new Error('The requester cannot receive private messages');
        destination = { chatId: userId, topicId: 0 };
    } else if (reminder?.originChatId !== undefined) {
        if (!(await canDeliverGroupReminder(db, settings, reminder.originChatId, key.chatId)))
            throw new Error('The requester cannot receive this private reminder');
    } else {
        const isTopicMessage =
            pending?.event.kind === 'message' &&
            storedMessage.parse(pending.event.payload).is_topic_message === true;
        Object.assign(sendOptions, telegramThreadOptions(key.topicId, isTopicMessage));
        if (input.targetRef !== undefined) {
            const messageId = await resolveVisibleMessage(db, key, input.targetRef);
            sendOptions.reply_parameters = { message_id: messageId };
        }
    }
    return { destination, telegramChatId: destination.chatId, directMessage, sendOptions };
}

export function createAgentActions(
    options: Pick<
        Options,
        'db' | 'api' | 'settings' | 'typing' | 'stickers' | 'delivery' | 'creatorId'
    > & {
        shell(key: AgentKey, command: string): Promise<string>;
        readPage?: (url: string, options?: LinkReadOptions) => Promise<string>;
    },
): AgentActions {
    const { db, api, settings, readPage, stickers, creatorId } = options;
    const delivery = options.delivery ?? createTelegramDelivery(db, api);

    return {
        readLink:
            readPage &&
            (async (key, input, signal) => {
                const pending = await pendingEvent(db, key);
                const links = pending ? await requestedLinks(db, pending.event) : [];
                const link = links.find(({ ref }) => ref === input.linkRef);
                if (!link) throw new Error('No such link in the current request');
                return readPage(link.url, {
                    offset: input.offset,
                    maxChars: input.maxChars,
                    chatId: String(key.chatId),
                    signal,
                });
            }),
        async reply(key, input, telemetry, signal) {
            const { destination, telegramChatId, directMessage, sendOptions } =
                await resolveDeliveryTarget(db, settings, key, input);
            const typingDestination = {
                chatId: telegramChatId,
                topicId: sendOptions.message_thread_id ?? 0,
                businessConnectionId: sendOptions.business_connection_id,
            };
            await options.typing.waitForReply(key, typingDestination, input.text, signal);
            signal?.throwIfAborted();
            const deliveredTexts: string[] = [];
            const traceId = telemetry?.propagation?.inject(telemetry)?.traceId;
            const sent = await delivery.sendMarkdown(
                telegramChatId,
                input.text,
                {
                    ...sendOptions,
                    link_preview_options: { is_disabled: !input.linkPreview },
                },
                async (message) => {
                    options.typing.replySent(key, typingDestination);
                    deliveredTexts.push(message.text);
                    traceDeliveredReplies(telemetry, deliveredTexts);
                    await rememberDelivery(db, destination, message, traceId);
                },
            );
            if (directMessage) return 'Sent to the requester in a private chat';
            return `Sent as ${sent.map((message) => messageRef(message.message_id)).join(', ')}`;
        },
        sendCreatorDm:
            creatorId !== undefined
                ? async (key, input, telemetry, signal) => {
                      if (
                          !(await canDirectMessage(db, settings, creatorId)) ||
                          !(await delivery.canSend(creatorId))
                      )
                          throw new Error('The creator cannot receive private messages');
                      const destination = { chatId: creatorId, topicId: 0 };
                      await options.typing.waitForReply(key, destination, input.text, signal);
                      signal?.throwIfAborted();
                      const deliveredTexts: string[] = [];
                      const traceId = telemetry?.propagation?.inject(telemetry)?.traceId;
                      await delivery.sendMarkdown(creatorId, input.text, {}, async (message) => {
                          options.typing.replySent(key, destination);
                          deliveredTexts.push(message.text);
                          traceDeliveredReplies(telemetry, deliveredTexts);
                          await rememberDelivery(db, destination, message, traceId);
                      });
                      return 'Sent to the creator in a private chat';
                  }
                : undefined,
        sendSticker:
            stickers &&
            (async (key, input, telemetry, signal) => {
                signal?.throwIfAborted();
                const { destination, telegramChatId, directMessage, sendOptions } =
                    await resolveDeliveryTarget(db, settings, key, { targetRef: input.targetRef });
                const sticker = await stickers.resolve(key.chatId, input.ref);
                signal?.throwIfAborted();
                const traceId = telemetry?.propagation?.inject(telemetry)?.traceId;
                const sent = await delivery.sendSticker(
                    telegramChatId,
                    sticker.fileId,
                    sendOptions,
                    async (message) => {
                        options.typing.stop(key);
                        traceDeliveredReplies(telemetry, [`[sticker: ${sticker.ref}]`]);
                        await rememberDelivery(db, destination, message, traceId);
                        if (!directMessage) {
                            await stickers.recordBotSend(destination.chatId, sticker.fileUniqueId);
                        }
                    },
                );
                if (directMessage) return 'Sent sticker to the requester in a private chat';
                return `Sent sticker ${sticker.ref} as ${messageRef(sent.message_id)}`;
            }),
        async react(key, input) {
            if (isBusinessChatId(key.chatId))
                throw new Error('Reactions are not supported in Telegram Business chats');
            const pending = await pendingEvent(db, key);
            if (
                pending &&
                requestsDirectMessage(pending.trigger ?? pending.event, pending.chatType)
            )
                throw new Error('Do not react in the group to a private reply request');
            const messageId = await resolveVisibleMessage(db, key, input.targetRef);
            const normalizedEmoji = input.emoji.trim().replaceAll('\uFE0F', '');
            await api.setMessageReaction(key.chatId, messageId, [
                { type: 'emoji', emoji: reactionEmoji.parse(normalizedEmoji) },
            ]);
            return 'Reaction sent';
        },
        async leaveChat(key) {
            const pending = await pendingEvent(db, key);
            if (
                pending?.event.kind !== 'message' ||
                (pending.chatType !== 'group' && pending.chatType !== 'supergroup')
            )
                throw new Error('Can only leave the group or supergroup of the current turn');
            await api.leaveChat(key.chatId);
            return 'Left the chat';
        },
        shell(key, input) {
            return options.shell(key, input.command);
        },
        history(key, input) {
            return searchHistory(db, key, input);
        },
    };
}

export function createConversationHandler(options: Options) {
    const { db, api, settings, sessions } = options;
    const delivery = options.delivery ?? createTelegramDelivery(db, api);
    const characterHandler = createCharacterHandler({ ...options, delivery });
    const chatContext = createTelegramChatContext(db, api);
    const previews = options.previews ?? createTelegramPreviews(options);
    const budgetNotices = new Map<string, number>();

    async function ensureCursor(key: AgentKey) {
        await db
            .insert(conversations)
            .values({ ...key, sessionId: `${key.chatId}_${key.topicId}` })
            .onConflictDoNothing();
        const rows = await db
            .select()
            .from(conversations)
            .where(
                and(eq(conversations.chatId, key.chatId), eq(conversations.topicId, key.topicId)),
            )
            .limit(1);
        return rows[0]!;
    }

    async function resetConversation(key: AgentKey, generation: number, eventId: number) {
        const nextGeneration = generation + 1;
        await sessions.reset(key);
        await sessions.mark(
            key,
            { generation: nextGeneration, eventId },
            `reset:${crypto.randomUUID()}`,
        );
        await db
            .update(conversations)
            .set({
                generation: nextGeneration,
                contextEventId: eventId,
                pendingRotation: false,
                pendingReset: null,
            })
            .where(
                and(eq(conversations.chatId, key.chatId), eq(conversations.topicId, key.topicId)),
            );
        return ensureCursor(key);
    }

    const { handleCommand, handleTrace } = createCommandHandler({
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

    async function redactHidden(key: AgentKey, requestId: string) {
        const hidden = await db
            .select({ id: events.id })
            .from(events)
            .where(
                and(
                    eq(events.chatId, key.chatId),
                    eq(events.topicId, key.topicId),
                    or(
                        and(eq(events.optedOut, true), eq(events.released, false)),
                        and(eq(events.kind, 'edit'), hiddenEditedMessage),
                    ),
                ),
            );
        if (hidden.length)
            await sessions.redact(
                key,
                hidden.map((row) => row.id),
                requestId,
            );
    }

    function eventPreviews(event: Event, model: string) {
        return event.kind === 'message' && options.imageModels.has(model)
            ? previewSources(storedMessage.parse(event.payload))
            : [];
    }

    async function contextMedia(text: string, sources: PreviewSource[]) {
        if (!sources.length) return { text };
        const loaded = await previews.load(sources);
        if (!loaded.length) return { images: [], text: `${text}\n[Image preview unavailable.]` };
        const kinds = loaded.map(({ kind }) => kind).join(', ');
        return {
            images: loaded.map(({ image }) => image),
            text: `${text}\n[Telegram previews (still images, in order): ${kinds}]`,
        };
    }

    type HistoryEntry = {
        row: Event;
        text: string;
        sources: PreviewSource[];
        sourceEventIds?: number[];
    };

    async function appendHistory(
        key: AgentKey,
        history: HistoryEntry[],
        generation: number,
        namespace: string,
    ) {
        async function prepare({
            row,
            text,
            sources,
            sourceEventIds,
        }: HistoryEntry): Promise<AgentEvent> {
            const entry = { id: row.id, generation, namespace, text };
            if (sourceEventIds) return { ...entry, sourceEventIds, role: 'system' };
            if (row.kind === 'bot_message')
                return { ...entry, role: 'assistant', timestamp: row.occurredAt.getTime() };
            if (row.kind === 'message' || row.kind === 'chat_event' || row.kind === 'edit')
                return { ...entry, ...(await contextMedia(text, sources)) };
            return { ...entry, role: 'system' };
        }

        if (key.chatId > 0 || isBusinessChatId(key.chatId)) {
            for (const event of history) await sessions.append(key, await prepare(event));
        } else {
            // Group history has at most five previews to download.
            for (const entry of await Promise.all(history.map(prepare)))
                await sessions.append(key, entry);
        }
    }

    async function fitHistory(
        newestFirst: Awaited<ReturnType<typeof contextCandidates>>,
        model: string,
        imageSlots: number,
        limit = maxHistoryCandidates,
    ) {
        if (limit === 0) return [];

        const history: HistoryEntry[] = [];
        let remaining = sessions.seedBudget(model);
        const rows = newestFirst.map(({ row }) => row);
        const [stickerLabels, replySources] = await Promise.all([
            options.stickers?.labels(eventStickerIds(rows)),
            visibleReplySources(
                db,
                rows.filter((row) => row.kind === 'message'),
            ),
        ]);
        for (const { row, summary } of newestFirst) {
            const message = row.kind === 'message' ? storedMessage.parse(row.payload) : undefined;
            if (message && !isBusinessChatId(row.chatId) && isCommand(message)) continue;
            // Don't replay a quoted user's text as part of an assistant message.
            const text =
                summary?.text ??
                (row.kind === 'bot_message'
                    ? formatEvent(row, stickerLabels)
                    : await formatEventWithReply(db, row, stickerLabels, replySources));
            const candidateSources = imageSlots > 0 ? eventPreviews(row, model) : [];
            const sources = candidateSources.slice(
                Math.max(0, candidateSources.length - imageSlots),
            );
            const cost = Buffer.byteLength(text, 'utf8') + 16_384 * sources.length;
            if (cost > remaining) continue;
            remaining -= cost;
            imageSlots -= sources.length;
            history.push({ row, text, sources, sourceEventIds: summary?.sourceEventIds });
            if (history.length === limit || remaining === 0) break;
        }
        return history.reverse();
    }

    async function completePendingReset(key: AgentKey, current: typeof conversations.$inferSelect) {
        if (current.pendingReset === null) return current;
        return resetConversation(key, current.generation, current.pendingReset);
    }

    async function rotateSessionIfNeeded(
        key: AgentKey,
        current: typeof conversations.$inferSelect,
        event: Event,
        model: string,
        contextRotationPercent: number,
        historyRebuildEvents: number,
        imageSlots: number,
    ) {
        const checkpoint = await sessions.checkpoint(key);
        const missingSession =
            !checkpoint && (current.contextEventId !== 0 || current.generation !== 0);
        const needsRotation =
            current.pendingRotation ||
            missingSession ||
            (checkpoint !== undefined && checkpoint.generation !== current.generation) ||
            (await sessions.shouldRotate(key, model, contextRotationPercent));
        if (!needsRotation) return { current, checkpoint };

        const candidates = await contextCandidates(
            db,
            and(
                eq(events.chatId, key.chatId),
                eq(events.topicId, key.topicId),
                eligibleAtRotation,
                lt(events.id, event.id),
            ),
            maxHistoryRebuildEvents,
        );

        const seed = await fitHistory(candidates, model, imageSlots, historyRebuildEvents);
        await db
            .update(conversations)
            .set({ pendingRotation: true })
            .where(
                and(eq(conversations.chatId, key.chatId), eq(conversations.topicId, key.topicId)),
            );
        await sessions.reset(key);
        const namespace = `seed:${crypto.randomUUID()}`;
        const nextGeneration = current.generation + 1;
        await appendHistory(key, seed, nextGeneration, namespace);
        const nextCheckpoint = { generation: nextGeneration, eventId: event.id - 1 };
        await sessions.mark(key, nextCheckpoint, namespace);

        await db.transaction(async (tx) => {
            await tx
                .update(events)
                .set({ released: true })
                .where(
                    and(
                        eq(events.chatId, key.chatId),
                        eq(events.topicId, key.topicId),
                        eq(events.optedOut, true),
                        eligibleAtRotation,
                    ),
                );
            await tx
                .update(conversations)
                .set({
                    generation: nextGeneration,
                    pendingRotation: false,
                    contextEventId: event.id - 1,
                })
                .where(
                    and(
                        eq(conversations.chatId, key.chatId),
                        eq(conversations.topicId, key.topicId),
                    ),
                );
        });
        return { current: await ensureCursor(key), checkpoint: nextCheckpoint };
    }

    async function syncPriorEvents(
        key: AgentKey,
        current: typeof conversations.$inferSelect,
        reconciled: { generation: number; eventId: number } | undefined,
        event: Event,
        model: string,
        imageSlots: number,
    ) {
        const replayFrom = reconciled?.generation === current.generation ? reconciled.eventId : 0;
        if (replayFrom >= event.id - 1) return;
        const prior = await contextCandidates(
            db,
            and(
                eq(events.chatId, key.chatId),
                eq(events.topicId, key.topicId),
                visibleEvents,
                ne(events.kind, 'bot_message'),
                gt(events.id, replayFrom),
                lt(events.id, event.id),
            ),
            maxHistoryCandidates,
        );

        const history = await fitHistory(prior, model, imageSlots);
        await appendHistory(key, history, current.generation, `generation:${current.generation}`);
    }

    async function characterReminderDue(
        key: AgentKey,
        firstEventId: number,
        beforeEventId: number,
    ) {
        const messages = await db
            .select({ id: events.id })
            .from(events)
            .where(
                and(
                    eq(events.chatId, key.chatId),
                    eq(events.topicId, key.topicId),
                    inArray(events.kind, ['message', 'bot_message']),
                    visibleEvents,
                    gte(events.id, firstEventId),
                    lt(events.id, beforeEventId),
                ),
            )
            .limit(characterReminderInterval);
        return messages.length === characterReminderInterval;
    }

    async function maybeNotifyBudgetExhausted(
        key: AgentKey,
        noticeChatId: number,
        userId: number,
        reason: string,
        userExhausted: boolean,
        dmOnly: boolean,
        notice: (key: string) => Promise<unknown>,
    ) {
        if (!dmOnly && reason !== 'private' && reason !== 'direct' && reason !== 'mention') return;
        const noticeKey = `${noticeChatId}:${userId}`;
        const lastNoticed = budgetNotices.get(noticeKey) ?? 0;
        if (
            Date.now() - lastNoticed < budgetNoticeCooldownMs ||
            (!dmOnly && !(await delivery.canSend(key.chatId)))
        )
            return;
        if (budgetNotices.size > 5000) budgetNotices.clear();
        budgetNotices.set(noticeKey, Date.now());
        await notice(userExhausted ? 'budget-user-exhausted' : 'budget-chat-exhausted');
    }

    async function handleMessage(
        updateId: number,
        message: Message,
        kind: 'message' | 'edit',
        deferReply = false,
    ) {
        const chatAllowed = await settings.isChatAllowed(message.chat.id);
        if (!chatAllowed) {
            const userId = message.from?.id;
            const name =
                kind === 'message' && isCommand(message, options.botUsername)
                    ? commandName(message, options.botUsername)
                    : undefined;
            const allowedCommand =
                name === '/json' ||
                (userId !== undefined &&
                    options.adminIds.includes(userId) &&
                    name === '/start' &&
                    message.chat.type === 'private');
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

        if (event.optedOut || !message.from) return;
        // Telegram uses a bot identity for anonymous admins posting as the group itself.
        const postedAsGroup =
            message.from.id === groupAnonymousBotId && message.sender_chat?.id === message.chat.id;
        if (message.from.is_bot && !postedAsGroup) return;
        if (!hasMessageContent(message)) return;
        if (
            message.chat.type !== 'private' &&
            Date.now() - message.date * 1000 > (options.groupReplyAgeMs ?? defaultGroupReplyAgeMs)
        )
            return;

        const key = { chatId: event.chatId, topicId: event.topicId };
        const delay = options.chatReplyDelayMs ?? defaultChatReplyDelayMs;
        if (delay > 0) {
            const pending = await findPendingChatReply(db, key);
            if (pending) {
                const [previous] = await db
                    .select({ userId: events.userId })
                    .from(events)
                    .where(eq(events.id, pending.eventId));
                if (previous?.userId === message.from.id && event.id > pending.eventId) {
                    await setPendingChatReply(db, key, {
                        triggerEventId: pending.triggerEventId,
                        reason: pending.reason,
                        eventId: event.id,
                        dueAt: new Date(Date.now() + delay),
                    });
                }
                return;
            }
        }
        const effective = await settings.resolve(key.chatId, message.from.id);
        const character = await options.characters?.get(key.chatId);
        const reason = replyReason(
            message,
            { id: options.botId, username: options.botUsername },
            {
                ...effective,
                names: character
                    ? [...effective.names, character.name, ...(character.names ?? [])]
                    : effective.names,
                canDmCreator: options.creatorId !== undefined,
            },
        );
        if (!reason) return;

        if (delay > 0 && !(await recentlyAnswered(key, event.occurredAt))) {
            await setPendingChatReply(db, key, {
                triggerEventId: event.id,
                eventId: event.id,
                reason,
                dueAt: new Date(Date.now() + delay),
            });
            return;
        }
        if (!deferReply)
            await runEvent(event, message.from.id, reason, effective, character, message);
    }

    async function recentlyAnswered(key: AgentKey, at: Date) {
        const [recent] = await db
            .select({ id: events.id })
            .from(events)
            .where(
                and(
                    eq(events.chatId, key.chatId),
                    eq(events.topicId, key.topicId),
                    eq(events.kind, 'bot_message'),
                    gte(events.occurredAt, new Date(at.getTime() - replyInactivityMs)),
                ),
            )
            .limit(1);
        return recent !== undefined;
    }

    async function runEvent(
        event: Event,
        userId: number,
        reason: string,
        effective: Awaited<ReturnType<Settings['resolve']>>,
        character: Awaited<ReturnType<NonNullable<Options['characters']>['get']>>,
        message?: Pick<Message, 'chat' | 'is_topic_message'>,
        business?: BusinessTurnContext,
        trigger = event,
    ) {
        const key = { chatId: event.chatId, topicId: event.topicId };
        const fromGroup =
            !business && message !== undefined && requestsDirectMessage(trigger, message.chat.type);
        const reminder =
            event.kind === 'reminder' ? storedReminder.parse(event.payload) : undefined;
        let destination = key;
        if (fromGroup) {
            const recipient = await groupDirectMessageRecipient(db, settings, {
                event: trigger,
                chatType: message.chat.type,
            });
            if (recipient === undefined) return;
            destination = { chatId: recipient, topicId: 0 };
        }
        const dmOnly = fromGroup || reminder?.originChatId !== undefined;
        const isPrivate = business ? true : message ? message.chat.type === 'private' : true;
        const topicOptions = telegramThreadOptions(
            destination.topicId,
            message?.is_topic_message === true,
        );
        async function notice(id: string, traceId?: string) {
            if (business) {
                try {
                    await delivery.send(business.ownerChatId, t(effective.locale, id));
                } catch (error) {
                    if (!(error instanceof PermanentTelegramError)) throw error;
                }
                return;
            }
            const sent = await delivery.send(
                destination.chatId,
                t(effective.locale, id),
                topicOptions,
            );
            if (isPrivate || dmOnly) await rememberDelivery(db, destination, sent, traceId);
            else await recordReplyTraces(db, destination.chatId, [sent.message_id], traceId);
        }
        const budget = await options.budgets.status(key.chatId, userId);
        if (budget.user === 0 || budget.chat === 0) {
            await maybeNotifyBudgetExhausted(
                key,
                business?.ownerChatId ?? key.chatId,
                userId,
                reason,
                budget.user === 0,
                dmOnly || Boolean(business),
                notice,
            );
            return;
        }
        if (business?.canReadMessages && event.messageId !== null) {
            await api
                .readBusinessMessage(business.connectionId, business.peerChatId, event.messageId)
                .catch(() => {});
        }
        if (!business && !dmOnly && !(await delivery.canSend(key.chatId))) return;

        const { model } = effective;
        const imageLimit = isPrivate ? Number.POSITIVE_INFINITY : maxGroupAttachments;
        const currentSources = eventPreviews(event, model).slice(-imageLimit);
        const historyImageSlots = imageLimit - currentSources.length;
        const cursor = await completePendingReset(key, await ensureCursor(key));
        await redactHidden(key, `reconcile:${eventRequestId(event)}`);
        const { current, checkpoint } = await rotateSessionIfNeeded(
            key,
            cursor,
            event,
            model,
            effective['ai.contextRotationPercent'],
            effective['ai.historyRebuildEvents'],
            historyImageSlots,
        );
        await syncPriorEvents(key, current, checkpoint, event, model, historyImageSlots);

        const isCommentThread =
            key.topicId !== 0 && message !== undefined && !message.is_topic_message;
        const instructions = buildInstructions({
            effective,
            character,
            isPrivate,
            isCommentThread,
            chatContext: message && !business ? await chatContext.read(message.chat) : undefined,
            business: business
                ? { owner: business.ownerLabel, peer: business.peerLabel }
                : undefined,
        });
        const stickerLabels = options.stickers
            ? await options.stickers.labels(eventStickerIds([event]))
            : undefined;
        let text = reminder
            ? `Scheduled reminder triggered (not a new Telegram message).\n${JSON.stringify({ id: event.reminderId, text: reminder.text, dueAt: reminder.dueAt, sourceRef: reminder.sourceRef })}\nExecute the task now. For an ordinary reminder, use tools.send_reply ${reminder.sourceRef ? 'with the supplied reply reference' : 'without a reply reference'}; do not merely confirm or reschedule.`
            : await formatEventWithReply(db, event, stickerLabels);
        if (isCommentThread) text = `[Telegram comment thread]\n${text}`;
        if (fromGroup)
            text = `The latest group request is DM-only. tools.send_reply delivers to the requester in private; do not react in the group. For a reminder, schedule it with self-contained text and confirm privately.\n${text}`;
        const links =
            options.linkReaderEnabled &&
            (reason === 'private' || reason === 'direct' || reason === 'mention')
                ? await requestedLinks(db, event)
                : [];
        if (links.length > 0) {
            text += `\nAvailable link references for tools.read_link (use only when needed): ${JSON.stringify(links)}`;
        }
        const content = await contextMedia(text, currentSources);
        await options.budgets.reconcile(key, await sessions.usage(key));
        await options.budgets.start(key, event.id);
        const reasoningLevel = effective['ai.reasoningLevel'];
        const typingDestination = business
            ? {
                  chatId: business.peerChatId,
                  topicId: 0,
                  businessConnectionId: business.connectionId,
              }
            : { ...destination, topicId: topicOptions.message_thread_id ?? 0 };
        const result = await options.typing.whileThinking(key, typingDestination, () =>
            sessions.run(key, {
                requestId: eventRequestId(event),
                eventId: event.id,
                generation: current.generation,
                model,
                reasoningLevel: reasoningLevel === 'default' ? undefined : reasoningLevel,
                ...content,
                instructions,
                characterReminderDue: (firstEventId) =>
                    characterReminderDue(key, firstEventId, event.id),
                shellEnabled: effective.shellEnabled,
                isPrivate,
                unsolicited: reason === 'random' || reason === 'keyword',
                canReact: !business,
                canReadLinks: options.linkReaderEnabled,
                canLeaveChat:
                    !business &&
                    (message?.chat.type === 'group' || message?.chat.type === 'supergroup'),
            }),
        );

        await options.budgets.record(
            key,
            userId,
            event.id,
            result.cumulativeUsage,
            result.settlement.status === 'done',
        );
        if (result.settlement.status !== 'done') {
            const settlement = result.settlement;
            const trainingDenied =
                settlement.status === 'unanswered' &&
                settlement.reason === 'model_error' &&
                typeof settlement.detail === 'string' &&
                settlement.detail.includes('opencode-go API error (400)') &&
                settlement.detail.includes('This OpenCode Go model trains on request data.');
            await notice(
                trainingDenied ? 'reply-training-denied' : 'reply-failed',
                settlement.trace?.traceId,
            );
        }
    }

    const tails = new Map<string, Promise<unknown>>();
    async function process(update: Update, context: { deferReply: boolean }) {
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
        if (message) return handleMessage(update.update_id, message, 'message', context.deferReply);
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

    async function loadBusinessTurn(business: ResolvedBusinessChat, chatId: number) {
        const [character, ownerLabel, chatRows] = await Promise.all([
            options.characters?.get(business.ownerChatId),
            findBusinessOwnerLabel(db, business.ownerUserId),
            db.select({ info: chats.info }).from(chats).where(eq(chats.id, chatId)).limit(1),
        ]);
        const peerLabel = formatPersonLabel(storedChatPeer.safeParse(chatRows[0]?.info).data ?? {});
        return {
            character,
            context: {
                connectionId: business.connectionId,
                ownerUserId: business.ownerUserId,
                ownerChatId: business.ownerChatId,
                peerChatId: business.peerChatId,
                canReadMessages: business.canReadMessages,
                ownerLabel,
                peerLabel,
            },
        };
    }

    async function runBusinessReply(
        event: Event,
        business: ResolvedBusinessChat,
        effective: Awaited<ReturnType<Settings['resolve']>>,
    ) {
        const { character, context } = await loadBusinessTurn(business, event.chatId);
        await runEvent(
            event,
            business.ownerUserId,
            'private',
            effective,
            character,
            undefined,
            context,
        );
    }

    async function processBusinessReply(chatId: number, now: Date) {
        const business = await findBusinessChat(db, chatId);
        if (
            !business?.pendingReplyEventId ||
            !business.pendingReplyAt ||
            business.pendingReplyAt > now
        )
            return;
        const [event] = await db
            .select()
            .from(events)
            .where(eq(events.id, business.pendingReplyEventId))
            .limit(1);
        if (
            event &&
            business.isEnabled &&
            business.canReply &&
            (await settings.isChatAllowed(business.ownerChatId)) &&
            (await ensureCursor({ chatId, topicId: 0 })).contextEventId < event.id
        ) {
            try {
                const effective = await settings.resolve(
                    business.ownerChatId,
                    business.ownerUserId,
                );
                await runBusinessReply(event, business, effective);
            } catch (error) {
                if (!(error instanceof PermanentTelegramError)) throw error;
                console.error('Permanent Telegram business request failure', error.telegramError);
            }
        }
        await setBusinessReply(db, chatId, null);
    }

    async function processChatReply(key: AgentKey, now: Date) {
        const pending = await findPendingChatReply(db, key);
        if (!pending || pending.dueAt > now) return;

        const messages = await db
            .select()
            .from(events)
            .where(inArray(events.id, [pending.triggerEventId, pending.eventId]));
        const trigger = messages.find(({ id }) => id === pending.triggerEventId);
        const event = messages.find(({ id }) => id === pending.eventId);
        const message = storedReplyMessage.safeParse(trigger?.payload).data;
        if (
            event &&
            trigger &&
            message &&
            !trigger.optedOut &&
            !event.optedOut &&
            trigger.userId !== null &&
            (await settings.isChatAllowed(key.chatId)) &&
            !(await isOptedOut(db, key.chatId, trigger.userId)) &&
            (await ensureCursor(key)).contextEventId < event.id
        ) {
            const effective = await settings.resolve(key.chatId, trigger.userId);
            const character = await options.characters?.get(key.chatId);
            try {
                await runEvent(
                    event,
                    trigger.userId,
                    pending.reason,
                    effective,
                    character,
                    message,
                    undefined,
                    trigger,
                );
            } catch (error) {
                if (!(error instanceof PermanentTelegramError)) throw error;
                console.error('Permanent Telegram request failure', error.telegramError);
            }
        }

        await setPendingChatReply(db, key, null);
    }

    function startPendingReplies() {
        return startReplyWorker(db, (key, now) =>
            inChatLane(
                key.chatId,
                () =>
                    isBusinessChatId(key.chatId)
                        ? processBusinessReply(key.chatId, now)
                        : processChatReply(key, now),
                key.topicId,
            ),
        );
    }

    async function handleBusinessMessage(
        updateId: number,
        message: Message,
        kind: 'message' | 'edit',
        deferReply = false,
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
            const { event } = remembered;
            if (
                kind === 'edit' ||
                !message.from ||
                message.from.is_bot ||
                message.sender_business_bot
            )
                return;
            if (message.from.id === connection.userId) {
                await handBackBusinessChat(db, storageChatId);
                return;
            }
            if (event.optedOut || !hasMessageContent(message)) return;
            const business = await findBusinessChat(db, storageChatId);
            if (!business?.isEnabled || !business.canReply) return;

            const effective = await settings.resolve(business.ownerChatId, business.ownerUserId);
            const delay = effective['ai.businessReplyDelaySeconds'];
            const active =
                business.secretaryActiveUntil !== null &&
                business.secretaryActiveUntil >= event.occurredAt;
            if (business.pendingReplyEventId !== null || (delay > 0 && !active)) {
                if (event.id > (business.pendingReplyEventId ?? 0)) {
                    await setBusinessReply(db, storageChatId, {
                        eventId: event.id,
                        at: new Date(Date.now() + delay * 1000),
                    });
                }
                return;
            }

            if (!deferReply) await runBusinessReply(event, business, effective);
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
            await runEvent(event, reminder.userId, 'private', effective, character);
        });
    }

    async function processUpdate(
        update: Update,
        context: { deferReply: boolean } = { deferReply: false },
    ) {
        // Ephemeral replies expire after 15 seconds; don't wait for generation or recovery.
        if (update.message && commandName(update.message, options.botUsername) === '/trace')
            return handleTrace(update.message);
        if (update.message?.ephemeral_message_id !== undefined) return;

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
                    context.deferReply,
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
            if (chatId === undefined) return process(update, context);
            const message = update.message ?? update.edited_message;
            const topicId = message ? await messageTopicId(db, message) : undefined;
            await inChatLane(chatId, () => process(update, context), topicId);
        } catch (error) {
            if (
                !(error instanceof PermanentTelegramError) ||
                !(await savedEvent(db, update.update_id))
            )
                throw error;
            console.error('Permanent Telegram request failure', error.telegramError);
        }
    }
    return Object.assign(processUpdate, { processReminder, startPendingReplies });
}
