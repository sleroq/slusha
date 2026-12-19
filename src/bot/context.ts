import { and, eq, gt, gte, inArray, lt, ne, or } from 'drizzle-orm';
import { maxGroupAttachments, type AgentEvent, type AgentKey, type AgentSessions } from '../agent';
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

const maxHistoryCandidates = 200;
const characterReminderInterval = 70;

export function createContext(options: {
    db: Db;
    sessions: AgentSessions;
    imageModels: ReadonlySet<string>;
    stickers?: Stickers;
    previews: ReturnType<typeof createTelegramPreviews>;
}) {
    const { db, sessions, previews } = options;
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

    function eventPreviews(
        event: Event,
        model: string,
        replies: Awaited<ReturnType<typeof visibleReplySources>>,
    ) {
        if (event.kind !== 'message' || !options.imageModels.has(model)) return [];
        const own = previewSources(storedMessage.parse(event.payload));
        const target = replies.get(event)?.source;
        if (!target) return own;
        // Keep the new message's attachments last so they win when slots are limited.
        const quoted = previewSources(target).map((source) => ({
            ...source,
            replyTo: target.message_id,
        }));
        return [...quoted, ...own];
    }

    async function contextMedia(text: string, sources: PreviewSource[]) {
        if (!sources.length) return { text };
        const loaded = await previews.load(sources);
        if (!loaded.length) return { images: [], text: `${text}\n[Image preview unavailable.]` };
        const kinds = loaded
            .map(({ kind, replyTo }) => (replyTo ? `${kind} (${messageRef(replyTo)})` : kind))
            .join(', ');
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
            const candidateSources = imageSlots > 0 ? eventPreviews(row, model, replySources) : [];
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
            ? await fitHistory(candidates, model, imageSlots, historyRebuildEvents)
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

    async function prepare(
        key: AgentKey,
        event: Event,
        effective: Awaited<ReturnType<Settings['resolve']>>,
        isPrivate: boolean,
        trigger: Event,
    ) {
        const { model } = effective;
        const imageLimit = isPrivate ? Number.POSITIVE_INFINITY : maxGroupAttachments;
        const replySources = await visibleReplySources(db, [event]);
        const currentSources = eventPreviews(event, model, replySources).slice(-imageLimit);
        const historyImageSlots = imageLimit - currentSources.length;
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
        );
        await syncPriorEvents(key, current, checkpoint, event, model, historyImageSlots);
        return { generation: current.generation, currentSources, replySources };
    }

    return { ensureCursor, resetConversation, prepare, contextMedia, characterReminderDue };
}
export type ConversationContext = ReturnType<typeof createContext>;
