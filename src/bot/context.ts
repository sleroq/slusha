import { and, eq, gt, gte, inArray, lt, ne, or } from 'drizzle-orm';
import { maxGroupAttachments, type AgentEvent, type AgentKey, type AgentSessions } from '../agent';
import type { Transcribe } from '../agent/transcribe';
import type { Db } from '../db/client';
import { conversations, events } from '../db/schema';
import { maxHistoryRebuildEvents, type Settings } from '../settings';
import type { Stickers } from '../stickers';
import { previewSources, type PreviewSource } from '../telegram/messages';
import type { createTelegramPreviews } from '../telegram/previews';
import { isBusinessChatId } from './business';
import {
    contextCandidates,
    eligibleAtRotation,
    eventRequestId,
    eventStickerIds,
    formatEvent,
    formatEventWithReply,
    hiddenEditedMessage,
    isCommand,
    messageRef,
    storedMessage,
    visibleEvents,
    visibleReplySources,
    type Event,
} from './events';
import { createVoices, type TurnVoices } from './voices';

const maxHistoryCandidates = 200;
const characterReminderInterval = 70;

export function createContext(options: {
    db: Db;
    sessions: AgentSessions;
    settings: Settings;
    transcribe?: Transcribe;
    imageModels: ReadonlySet<string>;
    stickers?: Stickers;
    previews: ReturnType<typeof createTelegramPreviews>;
}) {
    const { db, sessions, previews } = options;
    const voicesForTurn = createVoices(options);
    async function ensureCursor(key: AgentKey) {
        await db.insert(conversations).values(key).onConflictDoNothing();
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

    type Media = { sources: PreviewSource[] } & Awaited<ReturnType<TurnVoices['load']>>;
    type Message = ReturnType<typeof storedMessage.parse>;

    async function eventMedia(
        message: Message | undefined,
        reply: Message | undefined,
        model: string,
        voices: TurnVoices,
        slots: number,
    ): Promise<Media> {
        if (!message) return { sources: [], text: '', audio: [] };
        const voice = await voices.load(message, reply, slots);
        const remaining = slots - voice.audio.length;
        if (remaining <= 0 || !options.imageModels.has(model)) return { ...voice, sources: [] };
        // Keep the new message's attachments last so they win when slots are limited.
        const quoted = reply
            ? previewSources(reply).map((source) => ({
                  ...source,
                  replyTo: reply.message_id,
              }))
            : [];
        const sources = [...quoted, ...previewSources(message)].slice(-remaining);
        return { ...voice, sources };
    }

    async function contextMedia(text: string, media: Media) {
        const { sources, audio } = media;
        text += media.text;
        if (!sources.length) return audio.length ? { text, images: audio } : { text };
        const loaded = await previews.load(sources);
        if (!loaded.length) return { images: audio, text: `${text}\n[Image preview unavailable.]` };
        const kinds = loaded
            .map(({ kind, replyTo }) => (replyTo ? `${kind} (${messageRef(replyTo)})` : kind))
            .join(', ');
        return {
            images: [...loaded.map(({ image }) => image), ...audio],
            text: `${text}\n[Telegram previews (still images, in order): ${kinds}]`,
        };
    }

    type HistoryEntry = {
        row: Event;
        text: string;
        media: Media;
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
            media,
            sourceEventIds,
        }: HistoryEntry): Promise<AgentEvent> {
            const entry = { id: row.id, generation, namespace, text };
            if (sourceEventIds) return { ...entry, sourceEventIds, role: 'system' };
            if (row.kind === 'bot_message')
                return { ...entry, role: 'assistant', timestamp: row.occurredAt.getTime() };
            if (row.kind === 'message' || row.kind === 'chat_event' || row.kind === 'edit')
                return { ...entry, ...(await contextMedia(text, media)) };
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
        voices: TurnVoices,
        limit = maxHistoryCandidates,
    ) {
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
            const bytes = Buffer.byteLength(text, 'utf8');
            if (bytes > remaining) continue;
            const media = await eventMedia(
                message,
                replySources.get(row)?.source,
                model,
                voices,
                imageSlots,
            );
            const attachments = media.sources.length + media.audio.length;
            const cost = bytes + Buffer.byteLength(media.text, 'utf8') + 16_384 * attachments;
            if (cost > remaining) continue;
            remaining -= cost;
            imageSlots -= attachments;
            history.push({ row, text, media, sourceEventIds: summary?.sourceEventIds });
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
        voices: TurnVoices,
    ) {
        const checkpoint = await sessions.checkpoint(key);
        const missingSession =
            !checkpoint && (current.contextEventId !== 0 || current.generation !== 0);
        const needsRotation =
            current.pendingRotation ||
            missingSession ||
            (checkpoint !== undefined && checkpoint.generation !== current.generation) ||
            (await sessions.shouldRotate(
                key,
                model,
                contextRotationPercent,
                historyRebuildEvents > 0,
            ));
        if (!needsRotation) return { current, checkpoint };

        const candidates =
            historyRebuildEvents === 0
                ? []
                : await contextCandidates(
                      db,
                      and(
                          eq(events.chatId, key.chatId),
                          eq(events.topicId, key.topicId),
                          eligibleAtRotation,
                          lt(events.id, event.id),
                      ),
                      maxHistoryRebuildEvents,
                  );

        const seed = candidates.length
            ? await fitHistory(candidates, model, imageSlots, voices, historyRebuildEvents)
            : [];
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
        voices: TurnVoices,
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

        const history = await fitHistory(prior, model, imageSlots, voices);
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

    async function prepare(
        key: AgentKey,
        event: Event,
        effective: Awaited<ReturnType<Settings['resolve']>>,
        isPrivate: boolean,
        trigger: Event,
        userId: number,
    ) {
        const { model } = effective;
        const imageLimit = isPrivate ? Number.POSITIVE_INFINITY : maxGroupAttachments;
        const replySources = await visibleReplySources(db, [event]);
        const voices = voicesForTurn(key.chatId, userId, effective);
        const currentMedia = await eventMedia(
            event.kind === 'message' ? storedMessage.parse(event.payload) : undefined,
            replySources.get(event)?.source,
            model,
            voices,
            imageLimit,
        );
        const historyImageSlots =
            imageLimit - currentMedia.sources.length - currentMedia.audio.length;
        const cursor = await completePendingReset(key, await ensureCursor(key));
        await redactHidden(key, `reconcile:${eventRequestId(event)}`);
        const { current, checkpoint } = await rotateSessionIfNeeded(
            key,
            cursor,
            // With history off, still replay the current batch, starting at its trigger.
            effective['ai.historyRebuildEvents'] === 0 ? trigger : event,
            model,
            effective['ai.contextRotationPercent'],
            effective['ai.historyRebuildEvents'],
            historyImageSlots,
            voices,
        );
        await syncPriorEvents(key, current, checkpoint, event, model, historyImageSlots, voices);
        return {
            generation: current.generation,
            currentMedia,
            replySources,
            transcriptionAttempted: voices.transcriptionAttempted,
        };
    }

    return { ensureCursor, resetConversation, prepare, contextMedia, characterReminderDue };
}
export type ConversationContext = ReturnType<typeof createContext>;
