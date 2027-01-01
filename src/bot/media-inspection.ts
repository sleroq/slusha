import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AgentActions, AgentKey } from '../agent';
import type { Db } from '../db/client';
import { events } from '../db/schema';
import { lookupStickerLabels } from '../stickers';
import { anonymousReactionPrefix } from '../telegram/chat-events';
import { previewFields, previewSources, richMessageText } from '../telegram/messages';
import type { createTelegramPreviews } from '../telegram/previews';
import { isBusinessChatId } from './business';
import { isCommand, messageRef, parseMessageRef, pendingEvent, storedMessage } from './events';
import { historyScope } from './history';

const attachmentKeys = Object.keys(previewFields.shape).filter(
    (key) => !['text', 'caption', 'entities', 'caption_entities'].includes(key),
);

const maxReactionRows = 500;
const maxNamedReactors = 50;

type Json = z.infer<ReturnType<typeof z.json>>;

function cleanMetadata(value: Json): Json {
    if (Array.isArray(value)) return value.map(cleanMetadata);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
        Object.entries(value).flatMap(([key, item]) =>
            /^(file_id|file_unique_id|file_path|reply_to_message|external_reply|forward_origin|message|url|token|access_token)$/i.test(
                key,
            )
                ? []
                : [[key, cleanMetadata(item)]],
        ),
    );
}

export async function visibleMediaMessage(db: Db, key: AgentKey, targetRef: string) {
    const messageId = parseMessageRef(targetRef);
    if (!Number.isSafeInteger(messageId) || messageId <= 0)
        throw new Error(`Invalid message reference: ${targetRef}`);
    const [event] = await db
        .select()
        .from(events)
        .where(
            and(
                eq(events.messageId, messageId),
                inArray(events.kind, ['message', 'edit', 'bot_message']),
                historyScope(key),
            ),
        )
        .orderBy(desc(events.id))
        .limit(1);
    if (!event) throw new Error(`Message ${targetRef} is not available in this conversation`);
    const payload =
        event.kind === 'edit'
            ? z.object({ message: z.json() }).parse(event.payload).message
            : event.payload;
    const message = storedMessage.parse(payload);
    if (!isBusinessChatId(key.chatId) && isCommand(message))
        throw new Error(`Message ${targetRef} is not available in this conversation`);

    return { message, event, payload, messageId };
}

export function createMessageInspector({
    db,
    previews,
}: {
    db: Db;
    previews: ReturnType<typeof createTelegramPreviews>;
}): NonNullable<AgentActions['inspectMessage']> {
    return async (key, input, context) => {
        context.signal?.throwIfAborted();
        const { event, messageId, message, payload } = await visibleMediaMessage(
            db,
            key,
            input.targetRef,
        );

        const reactionRows = await db
            .select()
            .from(events)
            .where(
                and(
                    eq(events.messageId, messageId),
                    eq(events.kind, 'reaction'),
                    historyScope(key),
                ),
            )
            .orderBy(desc(events.occurredAt), desc(events.id))
            .limit(maxReactionRows + 1);
        const reactionSchema = z.object({
            user: z
                .object({
                    id: z.number(),
                    first_name: z.string().optional(),
                    username: z.string().optional(),
                })
                .optional(),
            actor_chat: z.object({ id: z.number(), title: z.string().optional() }).optional(),
            new_reaction: z.array(
                z.object({
                    type: z.string(),
                    emoji: z.string().optional(),
                    custom_emoji_id: z.string().optional(),
                }),
            ),
        });
        const identities = new Set<string>();
        const named = [];
        for (const row of reactionRows.slice(0, maxReactionRows)) {
            const parsed = reactionSchema.safeParse(row.payload);
            if (!parsed.success) continue;
            const { user, actor_chat: actor, new_reaction: reactions } = parsed.data;
            const identity = user ? `user:${user.id}` : actor ? `chat:${actor.id}` : undefined;
            if (!identity || identities.has(identity)) continue;
            identities.add(identity);
            if (!reactions.length) continue;
            named.push({
                name: user
                    ? [user.first_name, user.username ? `@${user.username}` : undefined]
                          .filter(Boolean)
                          .join(' ') || 'Unknown'
                    : (actor?.title ?? 'Unknown'),
                reactions: reactions.slice(0, 20),
            });
        }
        const [anonymous] = await db
            .select({ payload: events.payload })
            .from(events)
            .where(
                and(
                    eq(events.messageId, messageId),
                    eq(events.kind, 'chat_event'),
                    historyScope(key),
                    sql`${events.payload}->>'telegramSummary' like ${`${anonymousReactionPrefix}%`}`,
                ),
            )
            .orderBy(desc(events.occurredAt), desc(events.id))
            .limit(1);
        const summary = z.object({ telegramSummary: z.string() }).safeParse(anonymous?.payload);
        const countsSchema = z.array(z.object({ reaction: z.string(), count: z.number() }));
        let counts: z.infer<typeof countsSchema> | null = null;
        if (summary.success) {
            try {
                const parsed = countsSchema.safeParse(
                    JSON.parse(summary.data.telegramSummary.slice(anonymousReactionPrefix.length)),
                );
                if (parsed.success) counts = parsed.data.slice(0, 100);
            } catch {
                /* Invalid stored summary is unknown. */
            }
        }
        let replyRef: string | undefined;
        const replyId = message.reply_to_message?.message_id;
        if (
            replyId &&
            (!message.reply_to_message?.chat ||
                message.reply_to_message.chat.id === (message.chat?.id ?? key.chatId))
        ) {
            const [reply] = await db
                .select()
                .from(events)
                .where(
                    and(
                        eq(events.messageId, replyId),
                        inArray(events.kind, ['message', 'edit', 'bot_message']),
                        historyScope(key),
                    ),
                )
                .orderBy(desc(events.id))
                .limit(1);
            if (reply) {
                const replyPayload =
                    reply.kind === 'edit'
                        ? z.object({ message: z.json() }).parse(reply.payload).message
                        : reply.payload;
                if (isBusinessChatId(key.chatId) || !isCommand(storedMessage.parse(replyPayload)))
                    replyRef = messageRef(replyId);
            }
        }
        const author =
            message.sender_chat?.title ??
            ([
                message.from?.first_name,
                message.from?.username ? `@${message.from.username}` : undefined,
            ]
                .filter(Boolean)
                .join(' ') ||
                'Unknown');
        const metadata = {
            ref: input.targetRef,
            timestamp: event.occurredAt.toISOString(),
            author,
            text: message.text ?? richMessageText(message) ?? null,
            caption: message.caption ?? null,
            ...(replyRef && { replyRef }),
            reactions: {
                named: named.slice(0, maxNamedReactors),
                anonymous: counts,
                exhaustive: false,
                ...(reactionRows.length > maxReactionRows && { recentRowsLimited: true }),
                ...(named.length > maxNamedReactors && { namedReactorsLimited: true }),
            },
        };
        if (!input.includeMedia) return { metadata: JSON.stringify(metadata) };
        const raw = z.record(z.string(), z.json()).parse(payload);
        const attachments = Object.fromEntries(
            attachmentKeys
                .filter((name) => raw[name] !== undefined)
                .map((name) => [name, cleanMetadata(raw[name]!)]),
        );
        const stickerId = message.sticker?.file_unique_id;
        const stickerLabel = stickerId
            ? (await lookupStickerLabels(db, [stickerId])).get(stickerId)
            : undefined;
        const mediaMetadata = { ...metadata, attachments, stickerLabel };
        function unavailable(reason: string) {
            return {
                metadata: JSON.stringify({
                    ...mediaMetadata,
                    preview: { status: 'unavailable', reason },
                }),
            };
        }
        if (!context.supportsImages) return unavailable('current model does not support images');
        const sources = message.paid_media
            ? []
            : previewSources(message).filter(
                  (source) =>
                      !['custom emoji', 'audio artwork', 'document thumbnail'].includes(
                          source.kind,
                      ),
              );
        if (!sources.length) return unavailable('no supported visual media');
        context.signal?.throwIfAborted();
        const pending = await pendingEvent(db, key);
        if (!pending) return unavailable('no pending request');
        if (!(await context.reservePreview(pending.event.id)))
            return unavailable('preview limit reached');
        context.signal?.throwIfAborted();
        const [preview] = await previews.load(sources.slice(0, 1)).catch(() => []);
        context.signal?.throwIfAborted();
        if (!preview) return unavailable('preview could not be loaded');
        return {
            metadata: JSON.stringify({
                ...mediaMetadata,
                preview: { status: 'available', kind: preview.kind, still: true },
            }),
            preview: preview.image,
        };
    };
}
