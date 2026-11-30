import { and, asc, desc, eq, or, sql } from 'drizzle-orm';
import type { Message, MessageReactionUpdated } from 'grammy/types';
import { z } from 'zod';
import type { AgentKey } from '../agent';
import type { Reminder, ReminderSource } from '../agent/reminders';
import type { Db } from '../db/client';
import { chatMembers, chats, conversations, events, optOuts, users } from '../db/schema';
import type { Settings } from '../settings';
import { previewFields, previewSources } from '../telegram/messages';
import { wantsDirectMessage } from './reply-policy';

export type Event = typeof events.$inferSelect;

const messageContent = previewFields.extend({
    message_id: z.number(),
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
    reply_to_message: messageContent
        .extend({ chat: z.object({ id: z.number() }).optional() })
        .optional(),
    quote: z.object({ text: z.string(), position: z.number() }).optional(),
});

export const storedReminder = z.object({
    text: z.string(),
    dueAt: z.string(),
    sourceRef: z.string().optional(),
    originChatId: z.number().optional(),
});

export const storedEdit = z.object({ before: z.string(), message: storedMessage });

export const storedReaction = z.object({
    message_id: z.number(),
    old_reaction: z.array(z.unknown()),
    new_reaction: z.array(z.unknown()),
});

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

export function isCommand(message: { text?: string; caption?: string }) {
    return /^\/[a-z_]+(?:@\w+)?(?:\s|$)/i.test(messageText(message));
}

export function commandName(message: Message) {
    return messageText(message).split(/\s+/, 1)[0]?.split('@', 1)[0]?.toLowerCase();
}

export function eventRequestId(event: Pick<Event, 'updateId' | 'reminderId'>) {
    return event.reminderId === null ? String(event.updateId) : `reminder:${event.reminderId}`;
}

export async function pendingEvent(db: Db, key: AgentKey) {
    const [source] = await db
        .select({ event: events, chatType: chats.type })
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
        .where(and(eq(conversations.chatId, key.chatId), eq(conversations.topicId, key.topicId)))
        .limit(1);
    return source;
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
    const { event, chatType } = source;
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
    if ((await groupDirectMessageRecipient(db, settings, source)) !== undefined)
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

export function formatEvent(event: Event) {
    if (event.kind === 'reminder') {
        const { text, dueAt, sourceRef } = storedReminder.parse(event.payload);
        return `Previously triggered scheduled reminder: ${JSON.stringify({ id: event.reminderId, text, dueAt, sourceRef })}`;
    }
    if (event.kind === 'reaction') {
        const reaction = storedReaction.parse(event.payload);
        return `Reaction changed on ${messageRef(reaction.message_id)}: ${JSON.stringify(reaction.old_reaction)} -> ${JSON.stringify(reaction.new_reaction)}`;
    }
    if (event.kind === 'edit') {
        const payload = storedEdit.parse(event.payload);
        const author = messageAttribution(payload.message);
        return `Message ${messageRef(payload.message.message_id)} edited by ${author}: ${payload.before ?? ''} -> ${messageText(payload.message)}`;
    }
    const message = storedMessage.parse(event.payload);
    const reply = message.reply_to_message
        ? ` (reply to ${messageRef(message.reply_to_message.message_id)})`
        : '';
    const text = messageText(message) || attachmentLabel(message);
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

function attachmentLabel(message: z.infer<typeof messageContent>) {
    const kinds = [...new Set(previewSources(message).map(({ kind }) => kind))];
    return kinds.length ? `[Telegram attachment: ${kinds.join(', ')}]` : '';
}

export async function formatEventWithReply(db: Db, event: Event) {
    const line = formatEvent(event);
    if (event.kind !== 'message' && event.kind !== 'bot_message') return line;

    const { reply_to_message: source, quote } = storedMessage.parse(event.payload);
    if (source?.chat?.id !== event.chatId || isCommand(source)) return line;
    let text = messageText(source);
    const attachment = attachmentLabel(source);
    if (!text && !quote?.text && !attachment) return line;

    // A snapshot nested in a different author's event cannot be redacted with the source.
    // Never copy sources whose own opt-out protection can be revoked after a rotation.
    const [protectedSource] = await db
        .select({ id: events.id })
        .from(events)
        .where(
            and(
                eq(events.chatId, event.chatId),
                eq(events.messageId, source.message_id),
                eq(events.optedOut, true),
                or(eq(events.kind, 'message'), eq(events.kind, 'edit')),
            ),
        )
        .limit(1);
    const authorId = source.from?.id;
    if (
        protectedSource ||
        (authorId !== undefined && (await isOptedOut(db, event.chatId, authorId)))
    ) {
        return line;
    }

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

export async function formatHistoryEvent(db: Db, event: Event) {
    const stamp = event.occurredAt.toISOString().slice(0, 16).replace('T', ' ');
    return `[${stamp}Z] ${await formatEventWithReply(db, event)}`;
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
) {
    const prior = await savedEvent(db, updateId);
    if (prior) return prior;

    const chatId = message.chat.id;
    const userId = message.from?.id;
    // A reply thread in an ordinary group is not a separate conversation.
    const topicId =
        message.is_topic_message ||
        (message.message_thread_id !== undefined && (await isCommentMessage(db, message)))
            ? (message.message_thread_id ?? 0)
            : 0;
    const excluded = userId !== undefined && (await isOptedOut(db, chatId, userId));
    let payload: object = message;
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
        payload = { before, message };
    }

    await db
        .insert(chats)
        .values({ id: chatId, type: message.chat.type, info: message.chat })
        .onConflictDoUpdate({
            target: chats.id,
            set: { type: message.chat.type, info: message.chat },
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
            occurredAt: new Date(message.date * 1000),
            optedOut: excluded,
        })
        .onConflictDoNothing()
        .returning();
    return inserted[0] ?? (await savedEvent(db, updateId));
}

export async function rememberReaction(db: Db, updateId: number, reaction: MessageReactionUpdated) {
    if (await savedEvent(db, updateId)) return;
    const rows = await db
        .select()
        .from(events)
        .where(and(eq(events.chatId, reaction.chat.id), eq(events.messageId, reaction.message_id)))
        .orderBy(asc(events.id))
        .limit(1);
    const excluded = reaction.user
        ? await isOptedOut(db, reaction.chat.id, reaction.user.id)
        : false;
    await db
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
        .onConflictDoNothing();
}

export async function isCommentMessage(db: Db, message: Message) {
    if (message.is_automatic_forward || message.reply_to_message?.is_automatic_forward) return true;
    if (!message.message_thread_id) return false;
    const rows = await db
        .select({ payload: events.payload })
        .from(events)
        .where(
            and(
                eq(events.chatId, message.chat.id),
                eq(events.messageId, message.message_thread_id),
                eq(events.kind, 'message'),
            ),
        )
        .limit(1);
    return z.object({ is_automatic_forward: z.literal(true) }).safeParse(rows[0]?.payload).success;
}
