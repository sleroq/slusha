import { and, eq, isNotNull, sql } from 'drizzle-orm';
import type { AgentSessions } from '../agent';
import type { Db } from '../db/client';
import { chats, conversations, events } from '../db/schema';
import type { Budgets } from './budget';
import { eventRequestId } from './events';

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
            occurredAt: events.occurredAt,
            chatType: chats.type,
            hiddenHistory: sql<boolean>`exists (
            select 1 from events as hidden
            where hidden.chat_id = ${conversations.chatId} and hidden.topic_id = ${conversations.topicId}
              and hidden.opted_out and not hidden.released
        )`,
        })
        .from(conversations)
        .leftJoin(events, eq(conversations.pendingRunEventId, events.id))
        .leftJoin(chats, eq(conversations.chatId, chats.id))
        .where(isNotNull(conversations.pendingRunEventId));

    const runs: PendingRun[] = [];
    for (const row of rows) {
        if (
            row.eventId === null ||
            (row.updateId === null && row.reminderId === null) ||
            row.userId === null ||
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
        const privateChat = row.chatType === 'private';
        runs.push({
            chatId: row.chatId,
            topicId: row.topicId,
            eventId: row.eventId,
            updateId: row.updateId,
            requestId: eventRequestId(row),
            userId: row.userId,
            canResume:
                !row.pendingReset &&
                !row.pendingRotation &&
                !row.hiddenHistory &&
                (privateChat || Date.now() - row.occurredAt.getTime() <= groupReplyAgeMs),
        });
    }
    return runs;
}

export function startRecovery(sessions: AgentSessions, budgets: Budgets, runs: PendingRun[]) {
    const byChat = new Map<number, Promise<void>[]>();
    const all: Promise<void>[] = [];
    for (const run of runs) {
        const key = { chatId: run.chatId, topicId: run.topicId };
        const task = (async () => {
            try {
                const result = await sessions.recover(key, run.requestId);
                if (result)
                    await budgets.record(key, run.userId, run.eventId, result.cumulativeUsage);
                else await budgets.abandon(key);
            } catch (error) {
                console.error('Run recovery failed', { ...key, updateId: run.updateId }, error);
            }
        })();
        all.push(task);
        const list = byChat.get(run.chatId) ?? [];
        list.push(task);
        byChat.set(run.chatId, list);
    }
    const done = Promise.all(all).then(() => {});
    return {
        done,
        async waitForChat(chatId: number) {
            const tasks = byChat.get(chatId);
            if (!tasks) return;
            await Promise.all(tasks);
        },
    };
}

export async function recoverRuns(sessions: AgentSessions, budgets: Budgets, runs: PendingRun[]) {
    await startRecovery(sessions, budgets, runs).done;
}

export function resumeRequest(runs: PendingRun[], key: { chatId: number; topicId: number }) {
    const run = runs.find((item) => item.chatId === key.chatId && item.topicId === key.topicId);
    if (run?.canResume) return run.requestId;
    return undefined;
}
