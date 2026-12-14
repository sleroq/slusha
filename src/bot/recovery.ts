import { and, eq, isNotNull, or } from 'drizzle-orm';
import type { AgentSessions } from '../agent';
import type { Db } from '../db/client';
import { businessChats, chats, conversations, events } from '../db/schema';
import type { Budgets } from './budget';
import { eventRequestId, hiddenEditedMessage } from './events';

type PendingRun = {
    chatId: number;
    topicId: number;
    eventId: number;
    updateId: number | null;
    requestId: string;
    userId: number;
    canResume: boolean;
};

export async function pendingRuns(db: Db, groupReplyAgeMs: number): Promise<PendingRun[]> {
    const rows = await db
        .select({
            chatId: conversations.chatId,
            topicId: conversations.topicId,
            pendingReset: conversations.pendingReset,
            pendingRotation: conversations.pendingRotation,
            eventId: conversations.pendingRunEventId,
            updateId: events.updateId,
            reminderId: events.reminderId,
            userId: events.userId,
            businessOwnerUserId: businessChats.ownerUserId,
            occurredAt: events.occurredAt,
            chatType: chats.type,
        })
        .from(conversations)
        .leftJoin(events, eq(conversations.pendingRunEventId, events.id))
        .leftJoin(chats, eq(conversations.chatId, chats.id))
        .leftJoin(businessChats, eq(conversations.chatId, businessChats.chatId))
        .where(isNotNull(conversations.pendingRunEventId));

    const runs: PendingRun[] = [];
    for (const row of rows) {
        const userId = row.businessOwnerUserId ?? row.userId;
        if (
            row.eventId === null ||
            (row.updateId === null && row.reminderId === null) ||
            userId === null ||
            row.occurredAt === null ||
            row.chatType === null
        ) {
            console.error('Abandoning orphaned pending run', {
                chatId: row.chatId,
                topicId: row.topicId,
                eventId: row.eventId,
            });
            await db
                .update(conversations)
                .set({ pendingRunEventId: null })
                .where(
                    and(
                        eq(conversations.chatId, row.chatId),
                        eq(conversations.topicId, row.topicId),
                    ),
                );
            continue;
        }
        const privateChat = row.chatType === 'private' || row.chatType === 'business';
        runs.push({
            chatId: row.chatId,
            topicId: row.topicId,
            eventId: row.eventId,
            updateId: row.updateId,
            requestId: eventRequestId(row),
            userId,
            canResume:
                !row.pendingReset &&
                !row.pendingRotation &&
                (privateChat || Date.now() - row.occurredAt.getTime() <= groupReplyAgeMs),
        });
    }
    return runs;
}

export function startRecovery(sessions: AgentSessions, budgets: Budgets, runs: PendingRun[]) {
    const byChat = new Map<number, Map<number, Promise<void>>>();
    const all: Promise<void>[] = [];
    for (const run of runs) {
        const key = { chatId: run.chatId, topicId: run.topicId };
        const task = (async () => {
            try {
                const result = await sessions.recover(key, run.requestId);
                if (result)
                    await budgets.record(
                        key,
                        run.userId,
                        run.eventId,
                        result.cumulativeUsage,
                        result.settlement.status === 'done',
                    );
                else await budgets.abandon(key);
            } catch (error) {
                console.error('Run recovery failed', { ...key, updateId: run.updateId }, error);
            }
        })();
        all.push(task);
        const topics = byChat.get(run.chatId) ?? new Map<number, Promise<void>>();
        topics.set(run.topicId, task);
        byChat.set(run.chatId, topics);
    }
    const done = Promise.all(all).then(() => {});
    return {
        done,
        async waitForChat(chatId: number, topicId?: number) {
            const tasks = byChat.get(chatId);
            if (!tasks) return;
            if (topicId === undefined) await Promise.all(tasks.values());
            else await tasks.get(topicId);
        },
    };
}

export function resumeRequest(runs: PendingRun[], key: { chatId: number; topicId: number }) {
    const run = runs.find((item) => item.chatId === key.chatId && item.topicId === key.topicId);
    if (run?.canResume) return run.requestId;
    return undefined;
}

export async function resumeVisibleRequest(
    db: Db,
    runs: PendingRun[],
    key: { chatId: number; topicId: number },
    hasVisibleEvent: (ids: readonly number[]) => Promise<boolean>,
) {
    const requestId = resumeRequest(runs, key);
    if (requestId === undefined) return undefined;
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
    if (hidden.length && (await hasVisibleEvent(hidden.map(({ id }) => id)))) return undefined;
    return requestId;
}
