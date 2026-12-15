import { and, eq, gte, inArray, lte } from 'drizzle-orm';
import type { Message } from 'grammy/types';
import { z } from 'zod';
import type { AgentKey } from '../agent';
import type { Characters } from '../characters';
import type { Db } from '../db/client';
import { events, pendingChatReplies } from '../db/schema';
import type { Settings } from '../settings';
import { PermanentTelegramError } from '../telegram/delivery';
import { hasMessageContent } from '../telegram/messages';
import {
    dueBusinessReplies,
    findBusinessChat,
    handBackBusinessChat,
    isBusinessChatId,
    setBusinessReply,
} from './business';
import type { ConversationContext } from './context';
import { isOptedOut, type Event } from './events';
import { replyInactivityMs, replyReason } from './reply-policy';
import type { Turn } from './turn';

const groupAnonymousBotId = 1087968824;
export const defaultGroupReplyAgeMs = 15 * 60 * 1000;
const defaultChatReplyDelayMs = 10_000;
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

export function isExpiredGroupReply(
    chatType: string,
    at: Date,
    maxAgeMs = defaultGroupReplyAgeMs,
    now = Date.now(),
) {
    return chatType !== 'private' && chatType !== 'business' && now - at.getTime() > maxAgeMs;
}

async function findPendingChatReply(db: Db, key: AgentKey) {
    const [pending] = await db
        .select()
        .from(pendingChatReplies)
        .where(
            and(
                eq(pendingChatReplies.chatId, key.chatId),
                eq(pendingChatReplies.topicId, key.topicId),
            ),
        )
        .limit(1);
    return pending;
}

async function setPendingChatReply(
    db: Db,
    key: AgentKey,
    pending: Pick<
        typeof pendingChatReplies.$inferInsert,
        'triggerEventId' | 'eventId' | 'reason' | 'dueAt'
    > | null,
) {
    if (!pending) {
        await db
            .delete(pendingChatReplies)
            .where(
                and(
                    eq(pendingChatReplies.chatId, key.chatId),
                    eq(pendingChatReplies.topicId, key.topicId),
                ),
            );
        return;
    }
    await db
        .insert(pendingChatReplies)
        .values({ ...key, ...pending })
        .onConflictDoUpdate({
            target: [pendingChatReplies.chatId, pendingChatReplies.topicId],
            set: pending,
        });
}

const retryBackoffMs = [5_000, 15_000, 30_000, 60_000] as const;

function startReplyWorker(db: Db, reply: (key: AgentKey, now: Date) => Promise<void>) {
    const inFlight = new Map<string, Promise<void>>();
    const backoff = new Map<string, { attempts: number; retryAt: number }>();
    let polling: Promise<void> | undefined;

    function poll() {
        if (polling) return;
        const now = new Date();
        const nowMs = now.getTime();
        polling = (async () => {
            const [regular, business] = await Promise.all([
                db
                    .select({
                        chatId: pendingChatReplies.chatId,
                        topicId: pendingChatReplies.topicId,
                    })
                    .from(pendingChatReplies)
                    .where(lte(pendingChatReplies.dueAt, now)),
                dueBusinessReplies(db, now),
            ]);
            for (const key of [
                ...regular,
                ...business.map(({ chatId }) => ({ chatId, topicId: 0 })),
            ]) {
                const id = `${key.chatId}:${key.topicId}`;
                if (inFlight.has(id)) continue;
                const state = backoff.get(id);
                if (state && nowMs < state.retryAt) continue;

                const task = reply(key, now)
                    .then(() => {
                        backoff.delete(id);
                    })
                    .catch((error) => {
                        const attempts = (backoff.get(id)?.attempts ?? 0) + 1;
                        const delay =
                            retryBackoffMs[Math.min(attempts - 1, retryBackoffMs.length - 1)]!;
                        backoff.set(id, { attempts, retryAt: Date.now() + delay });
                        console.error('Pending reply failed', { ...key, attempts }, error);
                    })
                    .finally(() => {
                        inFlight.delete(id);
                    });
                inFlight.set(id, task);
            }
        })()
            .catch((error) => console.error('Could not load due replies', error))
            .finally(() => {
                polling = undefined;
            });
    }

    const timer = setInterval(poll, 1000);
    timer.unref();
    return async function stopPendingReplies() {
        clearInterval(timer);
        await polling;
        await Promise.all(inFlight.values());
    };
}

export function createReplyScheduler(options: {
    db: Db;
    botId: number;
    botUsername: string;
    creatorId?: number;
    settings: Settings;
    characters?: Characters;
    groupReplyAgeMs?: number;
    ensureCursor: ConversationContext['ensureCursor'];
    turn: Turn;
    inChatLane(
        this: void,
        chatId: number,
        work: () => Promise<void>,
        topicId?: number,
    ): Promise<void>;
}) {
    const { db, settings, ensureCursor, inChatLane } = options;
    const { runEvent, runBusinessReply } = options.turn;

    async function scheduleChatReply(event: Event, message: Message) {
        if (event.optedOut || !message.from) return;
        // Telegram uses a bot identity for anonymous admins posting as the group itself.
        const postedAsGroup =
            message.from.id === groupAnonymousBotId && message.sender_chat?.id === message.chat.id;
        if (message.from.is_bot && !postedAsGroup) return;
        if (!hasMessageContent(message)) return;
        if (isExpiredGroupReply(message.chat.type, event.occurredAt, options.groupReplyAgeMs))
            return;
        const key = { chatId: event.chatId, topicId: event.topicId };
        const pending = await findPendingChatReply(db, key);
        if (pending) {
            if (event.id <= pending.eventId) return;
            const [trigger] = await db
                .select({ userId: events.userId, occurredAt: events.occurredAt })
                .from(events)
                .where(eq(events.id, pending.triggerEventId));
            if (
                trigger &&
                !isExpiredGroupReply(message.chat.type, trigger.occurredAt, options.groupReplyAgeMs)
            ) {
                // Everyone contributes to this turn, but only the requester extends its deadline.
                await setPendingChatReply(db, key, {
                    triggerEventId: pending.triggerEventId,
                    reason: pending.reason,
                    eventId: event.id,
                    dueAt:
                        trigger.userId === message.from.id
                            ? new Date(Date.now() + defaultChatReplyDelayMs)
                            : pending.dueAt,
                });
                return;
            }
            await setPendingChatReply(db, key, null);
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

        if (!(await recentlyAnswered(key, event.occurredAt))) {
            await setPendingChatReply(db, key, {
                triggerEventId: event.id,
                eventId: event.id,
                reason,
                dueAt: new Date(Date.now() + defaultChatReplyDelayMs),
            });
            return;
        }
        await runEvent({ event, userId: message.from.id, reason, effective, character, message });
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

    async function scheduleBusinessReply(event: Event, message: Message, ownerId: number) {
        const storageChatId = event.chatId;
        if (!message.from || message.from.is_bot || message.sender_business_bot) return;
        if (message.from.id === ownerId) {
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

        await runBusinessReply(event, business, effective);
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
            !isExpiredGroupReply(
                message.chat.type,
                trigger.occurredAt,
                options.groupReplyAgeMs,
                now.getTime(),
            ) &&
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
                await runEvent({
                    event,
                    userId: trigger.userId,
                    reason: pending.reason,
                    effective,
                    character,
                    message,
                    trigger,
                });
            } catch (error) {
                if (!(error instanceof PermanentTelegramError)) throw error;
                console.error('Permanent Telegram request failure', error.telegramError);
            }
        }

        await setPendingChatReply(db, key, null);
    }

    function processDueReply(key: AgentKey, now: Date) {
        return inChatLane(
            key.chatId,
            () =>
                isBusinessChatId(key.chatId)
                    ? processBusinessReply(key.chatId, now)
                    : processChatReply(key, now),
            key.topicId,
        );
    }
    return {
        scheduleChatReply,
        scheduleBusinessReply,
        processDueReply,
        startPendingReplies: () => startReplyWorker(db, processDueReply),
    };
}
