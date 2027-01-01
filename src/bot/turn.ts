import type { Api } from 'grammy';
import type { Message } from 'grammy/types';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { contentFilterError, type AgentKey, type AgentSessions } from '../agent';
import type { Characters } from '../characters';
import type { Db } from '../db/client';
import { chats } from '../db/schema';
import { t } from '../i18n';
import type { Settings } from '../settings';
import type { Stickers } from '../stickers';
import type { createTelegramChatContext } from '../telegram/chat-context';
import {
    PermanentTelegramError,
    telegramThreadOptions,
    type createTelegramDelivery,
} from '../telegram/delivery';
import type { TelegramTyping } from '../telegram/typing';
import { rememberDelivery } from './actions';
import type { Budgets } from './budget';
import { findBusinessOwnerLabel, formatPersonLabel, type ResolvedBusinessChat } from './business';
import type { ConversationContext } from './context';
import {
    eventRequestId,
    eventStickerIds,
    formatEventWithReply,
    groupDirectMessageRecipient,
    requestsDirectMessage,
    storedReminder,
    type Event,
} from './events';
import { requestedLinks } from './link-requests';
import { buildInstructions } from './prompts';
import { recordReplyTraces } from './reply-traces';
import { createRuns } from './runs';

const budgetNoticeCooldownMs = 5 * 60 * 1000;
type BusinessTurnContext = {
    connectionId: string;
    ownerChatId: number;
    peerChatId: number;
    canReadMessages?: boolean;
    ownerLabel: string;
    peerLabel: string;
};

const storedChatPeer = z.object({
    first_name: z.string().optional(),
    last_name: z.string().optional(),
    username: z.string().optional(),
});

export function createTurn(options: {
    db: Db;
    api: Api;
    typing: TelegramTyping;
    budgets: Budgets;
    settings: Settings;
    sessions: AgentSessions;
    characters?: Characters;
    stickers?: Stickers;
    linkReaderEnabled?: boolean;
    delivery: ReturnType<typeof createTelegramDelivery>;
    chatContext: ReturnType<typeof createTelegramChatContext>;
    context: ConversationContext;
}) {
    const { db, api, settings, sessions, delivery, chatContext, context } = options;
    const runs = createRuns(db);
    const budgetNotices = new Map<string, number>();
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

    async function runEvent(input: {
        event: Event;
        userId: number;
        reason: string;
        effective: Awaited<ReturnType<Settings['resolve']>>;
        character: Awaited<ReturnType<Characters['get']>>;
        message?: Pick<Message, 'chat' | 'is_topic_message'>;
        business?: BusinessTurnContext;
        trigger?: Event;
    }) {
        const {
            event,
            userId,
            reason,
            effective,
            character,
            message,
            business,
            trigger = event,
        } = input;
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
        async function budgetAvailable() {
            const budget = await options.budgets.status(key.chatId, userId);
            if (budget.user !== 0 && budget.chat !== 0) return true;
            await maybeNotifyBudgetExhausted(
                key,
                business?.ownerChatId ?? key.chatId,
                userId,
                reason,
                budget.user === 0,
                dmOnly || Boolean(business),
                notice,
            );
            return false;
        }
        if (!(await budgetAvailable())) return;
        if (business?.canReadMessages && event.messageId !== null) {
            await api
                .readBusinessMessage(business.connectionId, business.peerChatId, event.messageId)
                .catch(() => {});
        }
        if (!business && !dmOnly && !(await delivery.canSend(key.chatId))) return;

        const { model } = effective;
        const { generation, currentMedia, replySources, transcriptionAttempted } =
            await context.prepare(key, event, effective, isPrivate, trigger, userId);

        if (transcriptionAttempted && !(await budgetAvailable())) return;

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
            : await formatEventWithReply(db, event, stickerLabels, replySources);
        if (isCommentThread) text = `[Telegram comment thread]\n${text}`;
        if (fromGroup)
            text = `The latest group request is DM-only. tools.send_reply delivers to the requester in private; do not react in the group. For a reminder, schedule it with self-contained text and confirm privately.\n${text}`;
        const links =
            options.linkReaderEnabled &&
            (reason === 'private' || reason === 'direct' || reason === 'mention')
                ? await requestedLinks(db, trigger.userId === event.userId ? event : trigger)
                : [];
        if (links.length > 0) {
            text += `\nAvailable link references for tools.read_link (use only when needed): ${JSON.stringify(links)}`;
        }
        const content = await context.contextMedia(text, currentMedia);
        await runs.reconcile(key, await sessions.usage(key));
        await runs.start(key, event.id);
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
                generation,
                model,
                reasoningLevel: reasoningLevel === 'default' ? undefined : reasoningLevel,
                ...content,
                instructions,
                characterReminderDue: (firstEventId) =>
                    context.characterReminderDue(key, firstEventId, event.id),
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

        await runs.record(
            key,
            userId,
            event.id,
            result.cumulativeUsage,
            result.settlement.status === 'done',
        );
        if (result.settlement.status !== 'done') {
            const settlement = result.settlement;
            const detail =
                settlement.status === 'unanswered' &&
                settlement.reason === 'model_error' &&
                typeof settlement.detail === 'string'
                    ? settlement.detail
                    : '';
            let id = 'reply-failed';
            if (detail.startsWith(contentFilterError)) id = 'reply-content-filter';
            else if (
                detail.includes('opencode-go API error (400)') &&
                detail.includes('This OpenCode Go model trains on request data.')
            )
                id = 'reply-training-denied';
            await notice(id, settlement.trace?.traceId);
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
        await runEvent({
            event,
            userId: business.ownerUserId,
            reason: 'private',
            effective,
            character,
            business: context,
        });
    }

    return { runEvent, runBusinessReply };
}
export type Turn = ReturnType<typeof createTurn>;
