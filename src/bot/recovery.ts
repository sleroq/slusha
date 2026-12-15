import { and, eq, isNotNull, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { isExpiredGroupReply } from './pending-replies';
import type { AgentSessions } from '../agent';
import type { Db } from '../db/client';
import { businessChats, chats, conversations, events, pendingChatReplies } from '../db/schema';
import { eventRequestId, hiddenEditedMessage } from './events';
import type { Runs } from './runs';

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
    const trigger = alias(events, 'trigger_event');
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
            triggerUserId: trigger.userId,
            triggerTime: trigger.occurredAt,
            businessOwnerUserId: businessChats.ownerUserId,
            occurredAt: events.occurredAt,
            chatType: chats.type,
        })
        .from(conversations)
        .leftJoin(events, eq(conversations.pendingRunEventId, events.id))
        .leftJoin(
            pendingChatReplies,
            and(
                eq(pendingChatReplies.chatId, conversations.chatId),
                eq(pendingChatReplies.topicId, conversations.topicId),
                eq(pendingChatReplies.eventId, events.id),
            ),
        )
        .leftJoin(trigger, eq(trigger.id, pendingChatReplies.triggerEventId))
        .leftJoin(chats, eq(conversations.chatId, chats.id))
        .leftJoin(businessChats, eq(conversations.chatId, businessChats.chatId))
        .where(isNotNull(conversations.pendingRunEventId));

    const runs: PendingRun[] = [];
    for (const row of rows) {
        const userId = row.businessOwnerUserId ?? row.triggerUserId ?? row.userId;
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
                !isExpiredGroupReply(
                    row.chatType,
                    row.triggerTime ?? row.occurredAt,
                    groupReplyAgeMs,
                ),
        });
    }
    return runs;
}

export function startRecovery(sessions: AgentSessions, runs: Runs, pending: PendingRun[]) {
    const byChat = new Map<number, Map<number, Promise<void>>>();
    const all: Promise<void>[] = [];
    for (const run of pending) {
        const key = { chatId: run.chatId, topicId: run.topicId };
        const task = (async () => {
            try {
                const result = await sessions.recover(key, run.requestId);
                if (result)
                    await runs.record(
                        key,
                        run.userId,
                        run.eventId,
                        result.cumulativeUsage,
                        result.settlement.status === 'done',
                    );
                else await runs.abandon(key);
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
        async waitForChat(this: void, chatId: number, topicId?: number) {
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
