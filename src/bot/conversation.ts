import { and, desc, eq, gt, lt, or } from 'drizzle-orm';
import type { Api } from 'grammy';
import type { Message, Update } from 'grammy/types';
import { z } from 'zod';
import {
    UnsupportedImageModelError,
    type AgentActions,
    type AgentEvent,
    type AgentKey,
    type AgentSessions,
} from '../agent';
import type { Reminder } from '../agent/reminders';
import type { Characters } from '../characters';
import type { Db } from '../db/client';
import { conversations, events } from '../db/schema';
import { t } from '../i18n';
import type { Settings } from '../settings';
import { traceDeliveredReplies } from '../telemetry/chat';
import { callbackChatId, createCharacterHandler } from '../telegram/character';
import { createTelegramDelivery, PermanentTelegramError } from '../telegram/delivery';
import { isImageMessage, previewSources } from '../telegram/messages';
import { createTelegramPreviews } from '../telegram/previews';
import type { TelegramTyping } from '../telegram/typing';
import type { Budgets } from './budget';
import { createCommandHandler, type CommandHandlerDeps } from './commands';
import {
    canDirectMessage,
    commandName,
    eligibleAtRotation,
    eventRequestId,
    formatEvent,
    formatEventWithReply,
    groupDirectMessageRecipient,
    hiddenEditedMessage,
    isCommand,
    isCommentMessage,
    isOptedOut,
    messageRef,
    messageText,
    pendingEvent,
    rememberMessage,
    rememberReaction,
    rememberReminder,
    requestsDirectMessage,
    resolveVisibleMessage,
    savedEvent,
    storedMessage,
    storedReminder,
    visibleEvents,
    type Event,
} from './events';
import { searchHistory } from './history';
import { buildInstructions } from './prompts';
import { replyReason } from './reply-policy';
import { recordReplyTraces } from './reply-traces';

const defaultGroupReplyAgeMs = 15 * 60 * 1000;
const budgetNoticeCooldownMs = 5 * 60 * 1000;
const maxHistoryCandidates = 200;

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
    telegramApiRoot?: string;
    settings: Settings;
    sessions: AgentSessions;
    budgets: Budgets;
    characters?: Characters;
    imageModels: ReadonlySet<string>;
    resetFiles(chatId: number): Promise<void>;
    adminIds: readonly number[];
    webAppUrl?: string;
    lookupTrace?: CommandHandlerDeps['lookupTrace'];
    groupReplyAgeMs?: number;
    waitForRecovery?: (chatId: number) => Promise<void>;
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
    });
}

export function createAgentActions(
    options: Pick<Options, 'db' | 'api' | 'settings' | 'typing'> & {
        shell(key: AgentKey, command: string): Promise<string>;
    },
): AgentActions {
    const { db, api, settings } = options;
    const delivery = createTelegramDelivery(db, api);

    return {
        async reply(key, input, telemetry) {
            const pending = await pendingEvent(db, key);
            const directMessage =
                input.dm || (pending && requestsDirectMessage(pending.event, pending.chatType));
            const reminder =
                pending?.event.kind === 'reminder'
                    ? storedReminder.parse(pending.event.payload)
                    : undefined;
            let destination = key;
            const sendOptions: Parameters<Api['sendMessage']>[2] = {};
            if (directMessage) {
                const userId =
                    pending && (await groupDirectMessageRecipient(db, settings, pending));
                if (userId === undefined)
                    throw new Error('The requester cannot receive private messages');
                destination = { chatId: userId, topicId: 0 };
            } else if (reminder?.originChatId !== undefined) {
                if (
                    !(await canDeliverGroupReminder(
                        db,
                        settings,
                        reminder.originChatId,
                        key.chatId,
                    ))
                )
                    throw new Error('The requester cannot receive this private reminder');
            } else {
                if (key.topicId) sendOptions.message_thread_id = key.topicId;
                if (input.targetRef !== undefined) {
                    const messageId = await resolveVisibleMessage(db, key, input.targetRef);
                    sendOptions.reply_parameters = { message_id: messageId };
                }
            }

            const deliveredTexts: string[] = [];
            const traceId = telemetry?.propagation?.inject(telemetry)?.traceId;
            const sent = await delivery.sendMarkdown(
                destination.chatId,
                input.text,
                sendOptions,
                async (message) => {
                    options.typing.stop(key);
                    deliveredTexts.push(message.text);
                    traceDeliveredReplies(telemetry, deliveredTexts);
                    await rememberDelivery(db, destination, message, traceId);
                },
            );
            if (directMessage) return 'Sent to the requester in a private chat';
            return `Sent as ${sent.map((message) => messageRef(message.message_id)).join(', ')}`;
        },
        async react(key, input) {
            const pending = await pendingEvent(db, key);
            if (pending && requestsDirectMessage(pending.event, pending.chatType))
                throw new Error('Do not react in the group to a private reply request');
            const messageId = await resolveVisibleMessage(db, key, input.targetRef);
            await api.setMessageReaction(key.chatId, messageId, [
                { type: 'emoji', emoji: reactionEmoji.parse(input.emoji) },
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
    const delivery = createTelegramDelivery(db, api);
    const characterHandler = createCharacterHandler(options);
    const previews = createTelegramPreviews(options);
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

    const { handleCommand, handleTrace } = createCommandHandler({
        db,
        delivery,
        settings,
        sessions,
        budgets: options.budgets,
        characters: options.characters,
        characterHandler,
        adminIds: options.adminIds,
        lookupTrace: options.lookupTrace,
        webAppUrl: options.webAppUrl,
        resetFiles: (chatId) => options.resetFiles(chatId),
        ensureCursor,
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

    async function contextMedia(event: Event, model: string, text: string) {
        if (event.kind !== 'message' || !options.imageModels.has(model)) return { text };
        const sources = previewSources(storedMessage.parse(event.payload));
        if (!sources.length) return { text };
        const loaded = await previews.load(sources);
        if (!loaded.length) return { images: [], text: `${text}\n[Image preview unavailable.]` };
        const kinds = loaded.map(({ kind }) => kind).join(', ');
        return {
            images: loaded.map(({ image }) => image),
            text: `${text}\n[Telegram previews (still images, in order): ${kinds}]`,
        };
    }

    async function appendContextEvent(
        key: AgentKey,
        row: Event,
        generation: number,
        namespace: string,
        model: string,
        text: string,
    ) {
        const entry = { id: row.id, generation, namespace, text };
        let contextEvent: AgentEvent;
        if (row.kind === 'bot_message') {
            contextEvent = { ...entry, role: 'assistant', timestamp: row.occurredAt.getTime() };
        } else if (row.kind === 'message') {
            contextEvent = { ...entry, ...(await contextMedia(row, model, text)) };
        } else {
            contextEvent = { ...entry, role: 'system' };
        }
        await sessions.append(key, contextEvent);
    }

    async function fitHistory(newestFirst: Event[], model: string, limit = maxHistoryCandidates) {
        const history: { row: Event; text: string; hasImage: boolean }[] = [];
        let remaining = sessions.seedBudget(model);
        const supportsImages = options.imageModels.has(model);
        for (const row of newestFirst) {
            const message = row.kind === 'message' ? storedMessage.parse(row.payload) : undefined;
            if (message && isCommand(message)) continue;
            // Don't replay a quoted user's text as part of an assistant message.
            const text =
                row.kind === 'bot_message' ? formatEvent(row) : await formatEventWithReply(db, row);
            const previews = message && supportsImages ? previewSources(message).length : 0;
            const cost = Buffer.byteLength(text, 'utf8') + 16_384 * previews;
            if (cost > remaining) continue;
            remaining -= cost;
            history.push({ row, text, hasImage: message !== undefined && isImageMessage(message) });
            if (history.length === limit || remaining === 0) break;
        }
        return history.reverse();
    }

    async function completePendingReset(key: AgentKey, current: typeof conversations.$inferSelect) {
        if (current.pendingReset === null) return current;
        await sessions.reset(key);
        await sessions.mark(
            key,
            { generation: current.generation + 1, eventId: current.pendingReset },
            `reset:${crypto.randomUUID()}`,
        );
        await db
            .update(conversations)
            .set({
                generation: current.generation + 1,
                contextEventId: current.pendingReset,
                pendingRotation: false,
                pendingReset: null,
            })
            .where(
                and(eq(conversations.chatId, key.chatId), eq(conversations.topicId, key.topicId)),
            );
        return ensureCursor(key);
    }

    async function rotateSessionIfNeeded(
        key: AgentKey,
        current: typeof conversations.$inferSelect,
        event: Event,
        model: string,
        notice: (key: string) => Promise<unknown>,
    ): Promise<{ current: typeof conversations.$inferSelect; blocked: boolean }> {
        const checkpoint = await sessions.checkpoint(key);
        const missingSession =
            !checkpoint && (current.contextEventId !== 0 || current.generation !== 0);
        const needsRotation =
            current.pendingRotation ||
            missingSession ||
            (checkpoint !== undefined && checkpoint.generation !== current.generation) ||
            (await sessions.shouldRotate(key, model));
        if (!needsRotation) return { current, blocked: false };

        const candidates = await db
            .select()
            .from(events)
            .where(
                and(
                    eq(events.chatId, key.chatId),
                    eq(events.topicId, key.topicId),
                    eligibleAtRotation,
                    lt(events.id, event.id),
                ),
            )
            .orderBy(desc(events.id))
            .limit(maxHistoryCandidates);

        const seed = await fitHistory(candidates, model, 20);
        if (!options.imageModels.has(model) && seed.some(({ hasImage }) => hasImage)) {
            await notice('image-history-unsupported');
            return { current, blocked: true };
        }

        await db
            .update(conversations)
            .set({ pendingRotation: true })
            .where(
                and(eq(conversations.chatId, key.chatId), eq(conversations.topicId, key.topicId)),
            );
        await sessions.reset(key);
        const namespace = `seed:${crypto.randomUUID()}`;
        const nextGeneration = current.generation + 1;
        for (const { row, text } of seed) {
            await appendContextEvent(key, row, nextGeneration, namespace, model, text);
        }
        await sessions.mark(key, { generation: nextGeneration, eventId: event.id - 1 }, namespace);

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
        return { current: await ensureCursor(key), blocked: false };
    }

    async function syncPriorEvents(
        key: AgentKey,
        current: typeof conversations.$inferSelect,
        event: Event,
        model: string,
        notice: (key: string) => Promise<unknown>,
    ): Promise<boolean> {
        const reconciled = await sessions.checkpoint(key);
        const replayFrom = reconciled?.generation === current.generation ? reconciled.eventId : 0;
        const prior = await db
            .select()
            .from(events)
            .where(
                and(
                    eq(events.chatId, key.chatId),
                    eq(events.topicId, key.topicId),
                    visibleEvents,
                    gt(events.id, replayFrom),
                    lt(events.id, event.id),
                ),
            )
            .orderBy(desc(events.id))
            .limit(maxHistoryCandidates);

        const history = await fitHistory(prior, model);
        if (!options.imageModels.has(model) && history.some(({ hasImage }) => hasImage)) {
            await notice('image-history-unsupported');
            return false;
        }

        const namespace = `generation:${current.generation}`;
        for (const { row, text } of history) {
            await appendContextEvent(key, row, current.generation, namespace, model, text);
        }
        return true;
    }

    async function maybeNotifyBudgetExhausted(
        key: AgentKey,
        userId: number,
        reason: string,
        userExhausted: boolean,
        dmOnly: boolean,
        notice: (key: string) => Promise<unknown>,
    ) {
        if (!dmOnly && reason !== 'private' && reason !== 'direct' && reason !== 'mention') return;
        const noticeKey = `${key.chatId}:${userId}`;
        const lastNoticed = budgetNotices.get(noticeKey) ?? 0;
        if (
            Date.now() - lastNoticed < budgetNoticeCooldownMs ||
            (!dmOnly && !(await delivery.canSend(key.chatId, key.topicId)))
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
                kind === 'message' && isCommand(message) ? commandName(message) : undefined;
            const allowedCommand =
                name === '/json' ||
                (userId !== undefined &&
                    options.adminIds.includes(userId) &&
                    name === '/start' &&
                    message.chat.type === 'private');
            if (!allowedCommand) return;
        }

        const event = await rememberMessage(db, updateId, message, kind);
        if (!event) throw new Error('Could not persist Telegram message');
        if (kind === 'edit') return;
        if (isCommand(message)) return handleCommand(message, event);

        if (event.optedOut || !message.from || message.from.is_bot || deferReply) return;
        if (!messageText(message) && !previewSources(message).length) return;
        if (
            message.chat.type !== 'private' &&
            Date.now() - message.date * 1000 > (options.groupReplyAgeMs ?? defaultGroupReplyAgeMs)
        )
            return;

        const key = { chatId: event.chatId, topicId: event.topicId };
        const effective = await settings.resolve(key.chatId, message.from.id);
        const character = await options.characters?.get(key.chatId);
        const replySettings = { ...effective, names: [...effective.names] };
        if (character) replySettings.names.push(character.name, ...(character.names ?? []));

        const reason = replyReason(
            message,
            { id: options.botId, username: options.botUsername },
            replySettings,
        );
        if (!reason) return;

        await runEvent(event, message.from.id, reason, effective, character, message);
    }

    async function runEvent(
        event: Event,
        userId: number,
        reason: string,
        effective: Awaited<ReturnType<Settings['resolve']>>,
        character: Awaited<ReturnType<NonNullable<Options['characters']>['get']>>,
        message?: Message,
    ) {
        const key = { chatId: event.chatId, topicId: event.topicId };
        const fromGroup = message !== undefined && requestsDirectMessage(event, message.chat.type);
        const reminder =
            event.kind === 'reminder' ? storedReminder.parse(event.payload) : undefined;
        let destination = key;
        if (fromGroup) {
            const recipient = await groupDirectMessageRecipient(db, settings, {
                event,
                chatType: message.chat.type,
            });
            if (recipient === undefined) return;
            destination = { chatId: recipient, topicId: 0 };
        }
        const dmOnly = fromGroup || reminder?.originChatId !== undefined;
        const isPrivate = message ? message.chat.type === 'private' : true;
        const topicOptions = destination.topicId
            ? { message_thread_id: destination.topicId }
            : undefined;
        async function notice(id: string, traceId?: string) {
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
                userId,
                reason,
                budget.user === 0,
                dmOnly,
                notice,
            );
            return;
        }
        if (!dmOnly && !(await delivery.canSend(key.chatId, key.topicId))) return;

        const { model } = effective;
        if (message && isImageMessage(message) && !options.imageModels.has(model)) {
            await notice('image-model-unsupported');
            return;
        }

        let current = await completePendingReset(key, await ensureCursor(key));
        await redactHidden(key, `reconcile:${eventRequestId(event)}`);

        const rotated = await rotateSessionIfNeeded(key, current, event, model, notice);
        if (rotated.blocked) return;
        current = rotated.current;

        if (!(await syncPriorEvents(key, current, event, model, notice))) return;

        try {
            const instructions = buildInstructions({
                effective,
                character,
                isPrivate,
                isComment: message ? await isCommentMessage(db, message) : false,
            });
            let text = reminder
                ? `Scheduled reminder triggered (not a new Telegram message).\n${JSON.stringify({ id: event.reminderId, text: reminder.text, dueAt: reminder.dueAt, sourceRef: reminder.sourceRef })}\nExecute the task now. For an ordinary reminder, use tools.send_reply ${reminder.sourceRef ? 'with the supplied reply reference' : 'without a reply reference'}; do not merely confirm or reschedule.`
                : await formatEventWithReply(db, event);
            if (fromGroup)
                text = `The latest group request is DM-only. tools.send_reply delivers to the requester in private; do not react in the group. For a reminder, schedule it with self-contained text and confirm privately.\n${text}`;
            const content = await contextMedia(event, model, text);
            if (
                content.images?.length === 0 &&
                message &&
                isImageMessage(message) &&
                !messageText(message)
            ) {
                await notice('image-unavailable');
                return;
            }
            await options.budgets.reconcile(key, await sessions.usage(key));
            await options.budgets.start(key, event.id);
            const reasoningLevel = effective['ai.reasoningLevel'];
            const result = await options.typing.whileThinking(key, destination, () =>
                sessions.run(key, {
                    requestId: eventRequestId(event),
                    eventId: event.id,
                    generation: current.generation,
                    model,
                    reasoningLevel: reasoningLevel === 'default' ? undefined : reasoningLevel,
                    ...content,
                    instructions,
                    shellEnabled: effective.shellEnabled,
                    isPrivate,
                    canLeaveChat:
                        message?.chat.type === 'group' || message?.chat.type === 'supergroup',
                }),
            );

            await options.budgets.record(key, userId, event.id, result.cumulativeUsage);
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
        } catch (error) {
            if (error instanceof UnsupportedImageModelError) {
                await options.budgets.abandon(key);
                await notice('image-session-unsupported');
            } else {
                throw error;
            }
        }
    }

    const tails = new Map<number, Promise<unknown>>();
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
        if (update.message)
            return handleMessage(update.update_id, update.message, 'message', context.deferReply);
        if (update.edited_message)
            return handleMessage(update.update_id, update.edited_message, 'edit');
        if (update.message_reaction) {
            if (!(await settings.isChatAllowed(update.message_reaction.chat.id))) return;
            await rememberReaction(db, update.update_id, update.message_reaction);
        }
    }

    async function inChatLane(chatId: number, work: () => Promise<void>) {
        const result = (tails.get(chatId) ?? Promise.resolve()).then(async () => {
            await options.waitForRecovery?.(chatId);
            await work();
        });
        const tail = result.catch(() => {});
        tails.set(chatId, tail);
        try {
            await result;
        } finally {
            if (tails.get(chatId) === tail) tails.delete(chatId);
        }
    }

    async function processReminder(
        reminder: Reminder,
        claim: () => Promise<boolean>,
        signal: AbortSignal,
    ) {
        await inChatLane(reminder.chatId, async () => {
            if (
                signal.aborted ||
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
        if (update.message && commandName(update.message) === '/trace')
            return handleTrace(update.message);
        if (update.message?.ephemeral_message_id !== undefined) return;

        const chatId =
            callbackChatId(update.callback_query?.data) ??
            update.message?.chat.id ??
            update.edited_message?.chat.id ??
            update.message_reaction?.chat.id;
        if (chatId === undefined) return process(update, context);
        try {
            await inChatLane(chatId, async () => {
                await process(update, context);
            });
        } catch (error) {
            if (
                !(error instanceof PermanentTelegramError) ||
                !(await savedEvent(db, update.update_id))
            )
                throw error;
            console.error('Permanent Telegram request failure', error.telegramError);
        }
    }
    return Object.assign(processUpdate, { processReminder });
}
