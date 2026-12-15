import { and, eq } from 'drizzle-orm';
import type { UsageState } from '@earendil-works/pi-durable';
import type { AgentKey } from '../agent';
import type { Db } from '../db/client';
import { conversations } from '../db/schema';
import { addUsage, totals, usageAccount } from './budget';

function forConversation(key: AgentKey) {
    return and(eq(conversations.chatId, key.chatId), eq(conversations.topicId, key.topicId));
}

export function createRuns(db: Db) {
    async function reconcile(key: AgentKey, state: UsageState) {
        const total = totals(state);
        const [conversation] = await db
            .select()
            .from(conversations)
            .where(forConversation(key))
            .limit(1);
        if (!conversation) throw new Error('Missing conversation for usage accounting');
        const nextInput = Math.min(conversation.accountedInput, total.input);
        const nextOutput = Math.min(conversation.accountedOutput, total.output);
        const nextCacheRead = Math.min(conversation.accountedCacheRead, total.cacheRead);
        const nextCostUsd = Math.min(conversation.accountedCostUsd ?? total.costUsd, total.costUsd);
        if (
            nextInput === conversation.accountedInput &&
            nextOutput === conversation.accountedOutput &&
            nextCacheRead === conversation.accountedCacheRead &&
            nextCostUsd === conversation.accountedCostUsd
        ) {
            return;
        }
        await db
            .update(conversations)
            .set({
                accountedInput: nextInput,
                accountedOutput: nextOutput,
                accountedCacheRead: nextCacheRead,
                accountedCostUsd: nextCostUsd,
            })
            .where(forConversation(key));
    }

    async function setPending(key: AgentKey, pendingRunEventId: number | null) {
        await db.update(conversations).set({ pendingRunEventId }).where(forConversation(key));
    }

    async function record(
        key: AgentKey,
        userId: number,
        eventId: number,
        state: UsageState,
        advanceContext = true,
    ) {
        const total = totals(state);
        const account = await usageAccount(db, key.chatId, userId);
        await db.transaction(async (tx) => {
            const [conversation] = await tx
                .select()
                .from(conversations)
                .where(forConversation(key))
                .limit(1);
            if (!conversation) throw new Error('Missing conversation for usage accounting');

            await addUsage(tx, account, {
                inputTokens: Math.max(0, total.input - conversation.accountedInput),
                outputTokens: Math.max(0, total.output - conversation.accountedOutput),
                cacheReadTokens: Math.max(0, total.cacheRead - conversation.accountedCacheRead),
                costUsd: total.costUsd - (conversation.accountedCostUsd ?? total.costUsd),
            });

            await tx
                .update(conversations)
                .set({
                    contextEventId: advanceContext
                        ? Math.max(conversation.contextEventId, eventId)
                        : conversation.contextEventId,
                    pendingRunEventId: null,
                    accountedInput: total.input,
                    accountedOutput: total.output,
                    accountedCacheRead: total.cacheRead,
                    accountedCostUsd: total.costUsd,
                })
                .where(forConversation(key));
        });
    }

    return {
        reconcile,
        start: (key: AgentKey, eventId: number) => setPending(key, eventId),
        abandon: (key: AgentKey) => setPending(key, null),
        record,
    };
}
export type Runs = ReturnType<typeof createRuns>;
