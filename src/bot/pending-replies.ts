import { and, eq, lte } from 'drizzle-orm';
import type { AgentKey } from '../agent';
import type { Db } from '../db/client';
import { pendingChatReplies } from '../db/schema';
import { dueBusinessReplies } from './business';

export async function findPendingChatReply(db: Db, key: AgentKey) {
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

export async function setPendingChatReply(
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

export function startReplyWorker(db: Db, reply: (key: AgentKey, now: Date) => Promise<void>) {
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
