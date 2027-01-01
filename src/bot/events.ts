import { and, asc, desc, eq, gte, inArray, not, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Message, MessageReactionUpdated } from 'grammy/types';
import { z } from 'zod';
import type { AgentKey } from '../agent';
import type { Reminder, ReminderSource } from '../agent/reminders';
import type { Db } from '../db/client';
import {
    chatMembers,
    chats,
    conversations,
    events,
    optOuts,
    pendingChatReplies,
    users,
} from '../db/schema';
import type { Settings } from '../settings';
import type { StickerLabel } from '../stickers';
import {
    anonymousReactionPrefix,
    describeServiceMessage,
    serviceFields,
} from '../telegram/chat-events';
import { describeAttachment, previewFields } from '../telegram/messages';
import { findBusinessChat, isBusinessChatId } from './business';
import { wantsDirectMessage } from './reply-policy';

export type Event = typeof events.$inferSelect;

const messageContent = previewFields.extend({
    ...serviceFields.shape,
    message_id: z.number(),
    is_topic_message: z.boolean().optional(),
    has_protected_content: z.boolean().optional(),
    from: z
        .object({
            id: z.number().optional(),
            first_name: z.string(),
            username: z.string().optional(),
            is_bot: z.boolean().optional(),
        })
        .optional(),
    sender_chat: z.object({ title: z.string().optional() }).optional(),
    forward_origin: z
        .discriminatedUnion('type', [
            z.object({
                type: z.literal('user'),
                sender_user: z.object({ first_name: z.string() }),
            }),
            z.object({ type: z.literal('hidden_user'), sender_user_name: z.string() }),
            z.object({
                type: z.literal('chat'),
                sender_chat: z.object({ title: z.string().optional() }),
            }),
            z.object({ type: z.literal('channel'), chat: z.object({ title: z.string() }) }),
        ])
        .optional(),
});

export const storedMessage = messageContent.extend({
    chat: z.object({ id: z.number() }).optional(),
    reply_to_message: messageContent
        .extend({ chat: z.object({ id: z.number() }).optional() })
        .optional(),
    quote: z.object({ text: z.string(), position: z.number() }).optional(),
    external_reply: z.unknown().optional(),
});

export const storedReminder = z.object({
    text: z.string(),
    dueAt: z.string(),
    sourceRef: z.string().optional(),
    originChatId: z.number().optional(),
});

const storedEdit = z.object({ before: z.string(), message: storedMessage });

const reactionItem = z.object({
    type: z.string().optional(),
    emoji: z.string().optional(),
    custom_emoji_id: z.string().optional(),
});

const storedReaction = z.object({
    message_id: z.number(),
    user: z.object({ first_name: z.string().optional() }).optional(),
    actor_chat: z.object({ title: z.string().optional() }).optional(),
    old_reaction: z.array(z.unknown()),
    new_reaction: z.array(z.unknown()),
});

function formatReactionList(items: readonly unknown[]): string {
    const labels: string[] = [];
    for (const item of items) {
        const parsed = reactionItem.safeParse(item);
        if (!parsed.success) continue;
        if (parsed.data.emoji) labels.push(parsed.data.emoji);
        else if (parsed.data.custom_emoji_id) labels.push(`custom:${parsed.data.custom_emoji_id}`);
        else if (parsed.data.type) labels.push(parsed.data.type);
    }
    return labels.length > 0 ? labels.join(' ') : 'none';
}

export const hiddenEditedMessage = sql`exists (
    select 1 from events as original
    where original.chat_id = ${events.chatId} and original.topic_id = ${events.topicId}
      and original.message_id = ${events.messageId} and original.kind = 'message'
      and original.opted_out and not original.released
)`;

export const visibleEvents = and(
    or(eq(events.optedOut, false), eq(events.released, true)),
    or(sql`${events.kind} <> 'edit'`, sql`not ${hiddenEditedMessage}`),
);

export const eligibleAtRotation = or(
    visibleEvents,
    and(
        eq(events.optedOut, true),
        sql`${events.userId} is not null and not exists (select 1 from opt_outs where chat_id = ${events.chatId} and user_id = ${events.userId})`,
    ),
);

export function messageText(message: { text?: string; caption?: string }) {
    return message.text ?? message.caption ?? '';
}

export function messageRef(messageId: number) {
    return `m${messageId}`;
}

export function parseMessageRef(targetRef: string): number {
    const match = /^m(\d+)$/.exec(targetRef.trim());
    if (!match) throw new Error(`Invalid message reference: ${targetRef}`);
    return Number(match[1]);
}

export function isCommand(message: { text?: string; caption?: string }, botUsername?: string) {
    const match = /^\/[a-z_]+(?:@(\w+))?(?:\s|$)/i.exec(messageText(message));
    if (!match) return false;
    const target = match[1];
    if (target && botUsername && target.toLowerCase() !== botUsername.toLowerCase()) return false;
    return true;
}

export function commandName(message: Message, botUsername?: string) {
    const token = messageText(message).split(/\s+/, 1)[0];
    if (!token?.startsWith('/')) return undefined;
    const [name, target] = token.split('@', 2);
    if (target && botUsername && target.toLowerCase() !== botUsername.toLowerCase()) {
        return undefined;
    }
    return name?.toLowerCase();
}

export function eventRequestId(event: Pick<Event, 'updateId' | 'reminderId'>) {
    return event.reminderId === null ? String(event.updateId) : `reminder:${event.reminderId}`;
}

export async function pendingEvent(db: Db, key: AgentKey) {
    const trigger = alias(events, 'trigger_event');
    const [source] = await db
        .select({ event: events, chatType: chats.type, trigger })
        .from(conversations)
        .innerJoin(
            events,
            and(
                eq(conversations.pendingRunEventId, events.id),
                eq(events.chatId, conversations.chatId),
                eq(events.topicId, conversations.topicId),
            ),
        )
        .innerJoin(chats, eq(chats.id, conversations.chatId))
        .leftJoin(
            pendingChatReplies,
            and(
                eq(pendingChatReplies.chatId, conversations.chatId),
                eq(pendingChatReplies.topicId, conversations.topicId),
                eq(pendingChatReplies.eventId, events.id),
            ),
        )
        .leftJoin(trigger, eq(trigger.id, pendingChatReplies.triggerEventId))
        .where(and(eq(conversations.chatId, key.chatId), eq(conversations.topicId, key.topicId)))
        .limit(1);
    if (!source) return;
    // The last message in a batch can be from a bystander. Tools act for the requester.
    const request =
        source.trigger && source.trigger.userId !== source.event.userId
            ? source.trigger
            : source.event;
    return { ...source, request };
}

export function requestsDirectMessage(event: Event, chatType: string) {
    if (event.kind !== 'message' || (chatType !== 'group' && chatType !== 'supergroup'))
        return false;
    const message = storedMessage.parse(event.payload);
    const repliedTo = message.reply_to_message;
    return (
        wantsDirectMessage(chatType, messageText(message)) ||
        (repliedTo !== undefined &&
            repliedTo.from?.id === event.userId &&
            wantsDirectMessage(chatType, messageText(repliedTo)))
    );
}

export async function readGroupTitle(db: Db, chatId: number) {
    const [chat] = await db
        .select({ title: sql<string | null>`${chats.info}->>'title'` })
        .from(chats)
        .where(and(eq(chats.id, chatId), inArray(chats.type, ['group', 'supergroup'])))
        .limit(1);
    return chat?.title ?? undefined;
}

export async function canDirectMessage(db: Db, settings: Settings, userId: number) {
    const [chat] = await db
        .select({ id: chats.id })
        .from(chats)
        .where(and(eq(chats.id, userId), eq(chats.type, 'private')))
        .limit(1);
    return (
        chat !== undefined &&
        (await settings.isChatAllowed(userId)) &&
        !(await isOptedOut(db, userId, userId))
    );
}

export async function groupDirectMessageRecipient(
    db: Db,
    settings: Settings,
    { event, chatType }: { event: Event; chatType: string },
) {
    if (event.kind !== 'message' || (chatType !== 'group' && chatType !== 'supergroup'))
        return undefined;
    const { userId } = event;
    const message = storedMessage.parse(event.payload);
    if (
        userId === null ||
        !message.from ||
        message.from.is_bot ||
        message.sender_chat ||
        event.optedOut ||
        (await isOptedOut(db, event.chatId, userId)) ||
        !(await canDirectMessage(db, settings, userId))
    )
        return undefined;
    return userId;
}

export async function reminderSource(
    db: Db,
    settings: Settings,
    key: AgentKey,
): Promise<ReminderSource | undefined> {
    const source = await pendingEvent(db, key);
    if (!source) return;
    const { request: event, chatType } = source;
    if (
        event.kind !== 'message' ||
        event.optedOut ||
        event.userId === null ||
        event.messageId === null
    )
        return;
    if (chatType === 'private') {
        if (await isOptedOut(db, key.chatId, event.userId)) return;
        return { eventId: event.id, userId: event.userId, sourceRef: messageRef(event.messageId) };
    }
    if (chatType === 'business') {
        const business = await findBusinessChat(db, key.chatId);
        if (!business?.isEnabled || !business.canReply) return;
        return {
            eventId: event.id,
            userId: business.ownerUserId,
            sourceRef: messageRef(event.messageId),
        };
    }
    if ((await groupDirectMessageRecipient(db, settings, { event, chatType })) !== undefined)
        return { eventId: event.id, userId: event.userId, dm: true };
}

export async function rememberReminder(db: Db, reminder: Reminder) {
    const [inserted] = await db
        .insert(events)
        .values({
            reminderId: reminder.id,
            chatId: reminder.chatId,
            topicId: reminder.topicId,
            userId: reminder.userId,
            kind: 'reminder',
            payload: {
                text: reminder.text,
                dueAt: new Date(reminder.dueAt).toISOString(),
                sourceRef: reminder.sourceRef,
                originChatId: reminder.originChatId,
            },
            occurredAt: new Date(),
            optedOut: false,
        })
        .onConflictDoNothing()
        .returning();
    if (inserted) return inserted;
    const [existing] = await db
        .select()
        .from(events)
        .where(eq(events.reminderId, reminder.id))
        .limit(1);
    return existing!;
}

export function eventStickerIds(rows: readonly Event[]): string[] {
    const ids: string[] = [];
    for (const row of rows) {
        if (row.kind !== 'message' && row.kind !== 'bot_message') continue;
        const parsed = storedMessage.safeParse(row.payload);
        if (!parsed.success) continue;
        if (parsed.data.sticker?.file_unique_id) ids.push(parsed.data.sticker.file_unique_id);
        if (parsed.data.reply_to_message?.sticker?.file_unique_id) {
            ids.push(parsed.data.reply_to_message.sticker.file_unique_id);
        }
    }
    return ids;
}

function replyTarget(message: z.infer<typeof storedMessage>, topicId: number) {
    const source = message.reply_to_message;
    // Telegram attaches the topic root to ordinary topic posts as a reply target.
    if (message.is_topic_message && source?.message_id === topicId && !message.quote)
        return undefined;
    return source;
}

export function formatEvent(
    event: Event,
    stickerLabels?: ReadonlyMap<string, StickerLabel>,
    replyAvailable = true,
) {
    if (event.kind === 'chat_event') {
        const { telegramSummary } = z.object({ telegramSummary: z.string() }).parse(event.payload);
        const ref = event.messageId === null ? '' : ` [${messageRef(event.messageId)}]`;
        return `Telegram event${ref}: ${telegramSummary}`;
    }
    if (event.kind === 'reminder') {
        const { text, dueAt, sourceRef } = storedReminder.parse(event.payload);
        return `Previously triggered scheduled reminder: ${JSON.stringify({ id: event.reminderId, text, dueAt, sourceRef })}`;
    }
    if (event.kind === 'reaction') {
        const reaction = storedReaction.parse(event.payload);
        const actor = reaction.user?.first_name ?? reaction.actor_chat?.title;
        const by = actor ? ` by ${actor}` : '';
        return `Reaction changed on ${messageRef(reaction.message_id)}${by}: ${formatReactionList(reaction.old_reaction)} -> ${formatReactionList(reaction.new_reaction)}`;
    }
    if (event.kind === 'edit') {
        const payload = storedEdit.parse(event.payload);
        const author = messageAttribution(payload.message);
        return `Message ${messageRef(payload.message.message_id)} edited by ${author}: ${payload.before} -> ${messageDescription(payload.message, stickerLabels)}`;
    }
    const message = storedMessage.parse(event.payload);
    const parent = replyTarget(message, event.topicId);
    const target = parent && replyAvailable ? messageRef(parent.message_id) : 'unavailable message';
    const reply = parent ? ` (reply to ${target})` : '';
    const text = messageDescription(message, stickerLabels);
    return `[${messageRef(message.message_id)}] ${messageAttribution(message)}${reply}: ${text}`;
}

function messageAttribution(message: z.infer<typeof messageContent>) {
    const sender = message.from?.first_name ?? message.sender_chat?.title ?? 'Unknown';
    const origin = message.forward_origin;
    if (!origin) return sender;

    let originalSender: string;
    switch (origin.type) {
        case 'user':
            originalSender = origin.sender_user.first_name;
            break;
        case 'hidden_user':
            originalSender = origin.sender_user_name;
            break;
        case 'chat':
            originalSender = origin.sender_chat.title ?? 'a chat';
            break;
        case 'channel':
            originalSender = origin.chat.title;
            break;
    }
    return `${sender} (forwarded from ${JSON.stringify(originalSender)})`;
}

function attachmentLabel(
    message: z.infer<typeof messageContent>,
    stickerLabels?: ReadonlyMap<string, StickerLabel>,
) {
    const uniqueId = message.sticker?.file_unique_id;
    if (uniqueId) {
        const label = stickerLabels?.get(uniqueId);
        if (label) return `[sticker: ${label.ref} — ${label.description}]`;
    }
    return describeAttachment(message);
}

function telegramSummary(
    message: z.infer<typeof messageContent>,
    stickerLabels?: ReadonlyMap<string, StickerLabel>,
) {
    return [attachmentLabel(message, stickerLabels), describeServiceMessage(message)]
        .filter(Boolean)
        .join('\n');
}

function messageDescription(
    message: z.infer<typeof messageContent>,
    stickerLabels?: ReadonlyMap<string, StickerLabel>,
) {
    return [messageText(message), telegramSummary(message, stickerLabels)]
        .filter(Boolean)
        .join('\n');
}

type ReplySource = {
    source: NonNullable<ReturnType<typeof storedMessage.parse>['reply_to_message']>;
    quote: ReturnType<typeof storedMessage.parse>['quote'];
};

export async function visibleReplySources(db: Db, rows: readonly Event[]) {
    const candidates = new Map<Event, ReplySource>();
    for (const event of rows) {
        if (event.kind !== 'message' && event.kind !== 'bot_message') continue;
        const message = storedMessage.parse(event.payload);
        const { chat, quote } = message;
        const source = replyTarget(message, event.topicId);
        if (
            !source ||
            source.chat?.id !== (chat?.id ?? event.chatId) ||
            (!isBusinessChatId(event.chatId) && isCommand(source))
        )
            continue;
        candidates.set(event, { source, quote });
    }
    if (!candidates.size) return candidates;

    const chatIds = [...new Set([...candidates.keys()].map((event) => event.chatId))];
    const messageIds = [
        ...new Set([...candidates.values()].map(({ source }) => source.message_id)),
    ];
    const authorIds = [
        ...new Set(
            [...candidates.values()].flatMap(({ source }) =>
                source.from?.id !== undefined ? [source.from.id] : [],
            ),
        ),
    ];
    const [protectedRows, optedOutRows] = await Promise.all([
        db
            .select({ chatId: events.chatId, messageId: events.messageId })
            .from(events)
            .where(
                and(
                    inArray(events.chatId, chatIds),
                    inArray(events.messageId, messageIds),
                    eq(events.optedOut, true),
                    or(eq(events.kind, 'message'), eq(events.kind, 'edit')),
                ),
            ),
        authorIds.length
            ? db
                  .select({ chatId: optOuts.chatId, userId: optOuts.userId })
                  .from(optOuts)
                  .where(and(inArray(optOuts.chatId, chatIds), inArray(optOuts.userId, authorIds)))
            : Promise.resolve([]),
    ]);

    const protectedKeys = new Set(protectedRows.map((row) => `${row.chatId}:${row.messageId}`));
    const optedOutKeys = new Set(optedOutRows.map((row) => `${row.chatId}:${row.userId}`));
    for (const [event, { source }] of candidates) {
        if (
            protectedKeys.has(`${event.chatId}:${source.message_id}`) ||
            (source.from && optedOutKeys.has(`${event.chatId}:${source.from.id}`))
        )
            candidates.delete(event);
    }
    return candidates;
}

export async function visibleReplySource(db: Db, event: Event) {
    return (await visibleReplySources(db, [event])).get(event);
}

export async function formatEventWithReply(
    db: Db,
    event: Event,
    stickerLabels?: ReadonlyMap<string, StickerLabel>,
    replySources?: ReadonlyMap<Event, ReplySource>,
) {
    const reply = replySources ? replySources.get(event) : await visibleReplySource(db, event);
    const line = formatEvent(event, stickerLabels, reply !== undefined);
    if (!reply) return line;
    const { source, quote } = reply;
    let text = messageText(source);
    const attachment = telegramSummary(source, stickerLabels);
    if (!text && !quote?.text && !attachment) return line;

    if (quote?.text) {
        // Telegram offsets and JS string indices are both in UTF-16 code units.
        const end = quote.position + quote.text.length;
        text =
            text.slice(quote.position, end) === quote.text
                ? `${text.slice(0, quote.position)}**${quote.text}**${text.slice(end)}`
                : `${text}\nSelected quote: **${quote.text}**`;
    }
    const replyText = [text, attachment].filter(Boolean).join('\n');
    return `${line}\nReply context [${messageRef(source.message_id)}] ${messageAttribution(source)}: ${replyText}`;
}

export async function formatHistoryEvent(
    db: Db,
    event: Event,
    stickerLabels?: ReadonlyMap<string, StickerLabel>,
    replySources?: ReadonlyMap<Event, ReplySource>,
) {
    const stamp = event.occurredAt.toISOString().slice(0, 16).replace('T', ' ');
    const line = replySources
        ? await formatEventWithReply(db, event, stickerLabels, replySources)
        : formatEvent(event, stickerLabels);
    return `[${stamp}Z] ${line}`;
}

type ContextCandidate = { row: Event; summary?: { text: string; sourceEventIds: number[] } };

const reactionEvent = sql`(${events.kind} = 'reaction' or (
    ${events.kind} = 'chat_event' and
    coalesce(${events.payload}->>'telegramSummary', '') like ${`${anonymousReactionPrefix}%`}
))`;

// Fetch reactions separately so a busy burst cannot push messages out of the replay window.
export async function contextCandidates(db: Db, scope: SQL | undefined, limit: number) {
    const messages = await db
        .select()
        .from(events)
        .where(and(scope, not(reactionEvent)))
        .orderBy(desc(events.id))
        .limit(limit);

    const oldest = messages.length === limit ? messages.at(-1)?.id : undefined;
    const reactions = await db
        .select()
        .from(events)
        .where(and(scope, reactionEvent, oldest === undefined ? undefined : gte(events.id, oldest)))
        .orderBy(desc(events.id));

    const candidates: ContextCandidate[] = messages.map((row) => ({ row }));
    const newest = reactions[0];
    if (newest && reactions.length > 7) {
        const people = new Map<number, string | undefined>();
        let otherUpdates = 0;
        for (const row of reactions) {
            if (row.userId === null || row.kind !== 'reaction') {
                otherUpdates++;
            } else if (!people.has(row.userId)) {
                people.set(row.userId, storedReaction.parse(row.payload).user?.first_name);
            }
        }
        const names = [...people.values()]
            .flatMap((name) => (name ? [name.replace(/\s+/g, ' ')] : []))
            .slice(0, 3);
        const others = people.size - names.length;
        if (names.length && others)
            names.push(`and ${others} ${others === 1 ? 'other' : 'others'}`);
        const parts = [];
        if (people.size) {
            const sample = names.join(', ');
            parts.push(
                `${people.size} ${people.size === 1 ? 'person' : 'people'} reacted to messages${sample ? ` (${sample})` : ''}`,
            );
        }
        if (otherUpdates) {
            parts.push(
                `${otherUpdates} anonymous or chat reaction ${otherUpdates === 1 ? 'update' : 'updates'}`,
            );
        }
        candidates.push({
            row: newest,
            summary: { text: parts.join('; '), sourceEventIds: reactions.map((row) => row.id) },
        });
    } else {
        for (const row of reactions) candidates.push({ row });
    }
    return candidates.sort((a, b) => b.row.id - a.row.id);
}

export async function savedEvent(db: Db, updateId: number) {
    const rows = await db.select().from(events).where(eq(events.updateId, updateId)).limit(1);
    return rows[0];
}

export async function isOptedOut(db: Db, chatId: number, userId: number) {
    const rows = await db
        .select()
        .from(optOuts)
        .where(and(eq(optOuts.chatId, chatId), eq(optOuts.userId, userId)))
        .limit(1);
    return rows.length > 0;
}

export async function resolveVisibleMessage(db: Db, key: AgentKey, targetRef: string) {
    const messageId = parseMessageRef(targetRef);
    const rows = await db
        .select({ id: events.id, messageId: events.messageId })
        .from(events)
        .where(
            and(
                eq(events.chatId, key.chatId),
                eq(events.topicId, key.topicId),
                eq(events.messageId, messageId),
                visibleEvents,
            ),
        )
        .orderBy(asc(events.id))
        .limit(1);
    if (!rows.length) throw new Error('Message is not available in this conversation');
    return messageId;
}

export async function rememberMessage(
    db: Db,
    updateId: number,
    message: Message,
    kind: 'message' | 'edit',
    storage?: { chatId: number; chatType: string },
) {
    const prior = await savedEvent(db, updateId);
    if (prior) return { event: prior, inserted: false };

    const chatId = storage?.chatId ?? message.chat.id;
    const chatType = storage?.chatType ?? message.chat.type;
    const userId = message.from?.id;
    const topicId = storage ? 0 : await messageTopicId(db, message);
    const excluded = userId !== undefined && (await isOptedOut(db, chatId, userId));
    const summary = telegramSummary(message);
    const stored = summary ? { ...message, telegramSummary: summary } : message;
    let payload: object = stored;
    if (kind === 'edit') {
        const [previous] = await db
            .select()
            .from(events)
            .where(
                and(
                    eq(events.chatId, chatId),
                    eq(events.topicId, topicId),
                    eq(events.messageId, message.message_id),
                    or(eq(events.kind, 'message'), eq(events.kind, 'edit')),
                    visibleEvents,
                ),
            )
            .orderBy(desc(events.id))
            .limit(1);
        let before = '';
        if (previous?.kind === 'message')
            before = messageText(storedMessage.parse(previous.payload));
        if (previous?.kind === 'edit')
            before = messageText(storedEdit.parse(previous.payload).message);
        const after = messageText(message);
        if (previous && before === after && !summary) {
            return { event: previous, inserted: false };
        }
        payload = { before, message: stored };
    }

    await db
        .insert(chats)
        .values({ id: chatId, type: chatType, info: message.chat })
        .onConflictDoUpdate({
            target: chats.id,
            set: { type: chatType, info: message.chat },
        });
    if (message.from) {
        await db
            .insert(users)
            .values({
                id: message.from.id,
                username: message.from.username,
                firstName: message.from.first_name,
                info: message.from,
                lastSeen: new Date(),
            })
            .onConflictDoUpdate({
                target: users.id,
                set: {
                    username: message.from.username,
                    firstName: message.from.first_name,
                    info: message.from,
                    lastSeen: new Date(),
                },
            });
        await db
            .insert(chatMembers)
            .values({ chatId, userId: message.from.id, lastSeen: new Date() })
            .onConflictDoUpdate({
                target: [chatMembers.chatId, chatMembers.userId],
                set: { lastSeen: new Date() },
            });
    }

    const inserted = await db
        .insert(events)
        .values({
            updateId,
            chatId,
            topicId,
            messageId: message.message_id,
            userId,
            kind,
            payload,
            occurredAt: new Date(
                ((kind === 'edit' ? message.edit_date : undefined) ?? message.date) * 1000,
            ),
            optedOut: excluded,
        })
        .onConflictDoNothing()
        .returning();
    if (inserted[0]) return { event: inserted[0], inserted: true };
    const existing = await savedEvent(db, updateId);
    return existing ? { event: existing, inserted: false } : undefined;
}

export async function rememberChatEvent(
    db: Db,
    updateId: number,
    chatId: number,
    {
        date,
        text,
        userId,
        messageId,
    }: { date: number; text: string; userId?: number; messageId?: number },
) {
    const [target] =
        messageId === undefined
            ? []
            : await db
                  .select({ topicId: events.topicId })
                  .from(events)
                  .where(and(eq(events.chatId, chatId), eq(events.messageId, messageId)))
                  .orderBy(asc(events.id))
                  .limit(1);
    await db
        .insert(events)
        .values({
            updateId,
            chatId,
            topicId: target?.topicId ?? 0,
            messageId,
            userId,
            kind: 'chat_event',
            payload: { telegramSummary: text },
            occurredAt: new Date(date * 1000),
            optedOut: userId !== undefined && (await isOptedOut(db, chatId, userId)),
        })
        .onConflictDoNothing();
}

export async function rememberReaction(db: Db, updateId: number, reaction: MessageReactionUpdated) {
    if (await savedEvent(db, updateId)) return false;
    const rows = await db
        .select()
        .from(events)
        .where(and(eq(events.chatId, reaction.chat.id), eq(events.messageId, reaction.message_id)))
        .orderBy(asc(events.id))
        .limit(1);
    const excluded = reaction.user
        ? await isOptedOut(db, reaction.chat.id, reaction.user.id)
        : false;
    const inserted = await db
        .insert(events)
        .values({
            updateId,
            chatId: reaction.chat.id,
            topicId: rows[0]?.topicId ?? 0,
            messageId: reaction.message_id,
            userId: reaction.user?.id,
            kind: 'reaction',
            payload: reaction,
            occurredAt: new Date(reaction.date * 1000),
            optedOut: excluded,
        })
        .onConflictDoNothing()
        .returning({ id: events.id });
    return inserted.length > 0;
}

export async function messageTopicId(db: Db, message: Message) {
    if (message.is_topic_message) return message.message_thread_id ?? 0;
    return (await commentThreadId(db, message)) ?? 0;
}

async function commentThreadId(db: Db, message: Message) {
    if (message.is_automatic_forward) return message.message_id;
    const reply = message.reply_to_message;
    const parentId = reply?.chat.id === message.chat.id ? reply.message_id : undefined;
    if (parentId && reply?.is_automatic_forward) return parentId;
    const ids = [message.message_thread_id, parentId].filter(
        (id): id is number => id !== undefined,
    );
    if (!ids.length) return undefined;
    const rows = await db
        .select({ messageId: events.messageId, topicId: events.topicId, payload: events.payload })
        .from(events)
        .where(
            and(
                eq(events.chatId, message.chat.id),
                inArray(events.messageId, ids),
                inArray(events.kind, ['message', 'bot_message']),
            ),
        );
    const root = rows.find((row) => row.messageId === message.message_thread_id);
    const forward = z.object({ is_automatic_forward: z.literal(true) });
    if (root?.messageId && forward.safeParse(root.payload).success) return root.messageId;
    const parent = rows.find((row) => row.messageId === parentId);
    if (
        parent?.topicId &&
        (message.message_thread_id === undefined || message.message_thread_id === parent.topicId) &&
        !z.object({ is_topic_message: z.literal(true) }).safeParse(parent.payload).success
    )
        return parent.topicId;
}
