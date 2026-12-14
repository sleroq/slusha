import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Usage } from '@earendil-works/pi-ai';
import type { UsageState } from '@earendil-works/pi-durable';
import type { AgentKey } from '../agent';
import type { Db } from '../db/client';
import { chatCosts, chats, conversations, events, usage } from '../db/schema';
import { findBusinessChat, isBusinessChatId } from './business';

export type BudgetLimits = { user?: number; chat?: number };

function weekStart(now = new Date()) {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
    return day.toISOString().slice(0, 10);
}

function totals(state: UsageState) {
    const result = { input: 0, output: 0, cacheRead: 0, costUsd: 0 };
    for (const counter of [...Object.values(state.models), ...Object.values(state.tools)]) {
        result.input += counter.input;
        result.output += counter.output;
        result.cacheRead += counter.cacheRead;
        result.costUsd += counter.cost.total;
    }
    return result;
}

function forConversation(key: AgentKey) {
    return and(eq(conversations.chatId, key.chatId), eq(conversations.topicId, key.topicId));
}

async function addUsage(
    db: Pick<Db, 'insert'>,
    userId: number,
    accountChatId: number,
    week: string,
    delta: Pick<typeof usage.$inferInsert, 'inputTokens' | 'outputTokens' | 'cacheReadTokens'>,
) {
    await db
        .insert(usage)
        .values([
            { accountType: 'user', accountId: userId, weekStart: week, ...delta },
            { accountType: 'chat', accountId: accountChatId, weekStart: week, ...delta },
        ])
        .onConflictDoUpdate({
            target: [usage.accountType, usage.accountId, usage.weekStart],
            set: {
                inputTokens: sql`${usage.inputTokens} + ${delta.inputTokens}`,
                outputTokens: sql`${usage.outputTokens} + ${delta.outputTokens}`,
                cacheReadTokens: sql`${usage.cacheReadTokens} + ${delta.cacheReadTokens}`,
            },
        });
}

async function addChatCost(db: Pick<Db, 'insert'>, chatId: number, week: string, costUsd: number) {
    if (chatId === 0 || costUsd <= 0) return;
    await db
        .insert(chatCosts)
        .values({ chatId, weekStart: week, costUsd })
        .onConflictDoUpdate({
            target: [chatCosts.chatId, chatCosts.weekStart],
            set: { costUsd: sql`${chatCosts.costUsd} + ${costUsd}` },
        });
}

export async function readChatUsage(db: Db, chatIds: number[]) {
    const rows = await db
        .select({
            chatId: chats.id,
            costUsd: chatCosts.costUsd,
            lastActiveAt: sql`(
                select ${events.occurredAt} from ${events}
                where ${events.chatId} = ${chats.id}
                order by ${events.occurredAt} desc limit 1
            )`.mapWith(events.occurredAt),
        })
        .from(chats)
        .leftJoin(
            chatCosts,
            and(eq(chatCosts.chatId, chats.id), eq(chatCosts.weekStart, weekStart())),
        )
        .where(inArray(chats.id, chatIds));
    return new Map(
        rows.map(({ chatId, costUsd, lastActiveAt }) => [
            chatId,
            { costUsd, lastActiveAt: lastActiveAt?.toISOString() ?? null },
        ]),
    );
}

export function createBudgets(db: Db, limits: BudgetLimits) {
    async function remaining(
        accountType: 'user' | 'chat',
        accountId: number,
        limit: number | undefined,
    ) {
        if (limit === undefined) return null;
        const [row] = await db
            .select()
            .from(usage)
            .where(
                and(
                    eq(usage.accountType, accountType),
                    eq(usage.accountId, accountId),
                    eq(usage.weekStart, weekStart()),
                ),
            )
            .limit(1);
        if (!row) return 100;
        const spent = row.inputTokens + row.outputTokens + row.cacheReadTokens;
        return Math.max(0, (100 * (limit - spent)) / limit);
    }

    async function chatAccount(chatId: number) {
        if (!isBusinessChatId(chatId)) return chatId;
        const business = await findBusinessChat(db, chatId);
        if (!business) throw new Error('Missing business chat for usage accounting');
        return business.ownerChatId;
    }

    async function status(chatId: number, userId: number) {
        const accountId = limits.chat === undefined ? chatId : await chatAccount(chatId);
        const [user, chat] = await Promise.all([
            remaining('user', userId, limits.user),
            remaining('chat', accountId, limits.chat),
        ]);
        return { user, chat };
    }

    async function permits(chatId: number, userId: number) {
        const result = await status(chatId, userId);
        return result.user !== 0 && result.chat !== 0;
    }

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
        const accountChatId = await chatAccount(key.chatId);
        const week = weekStart();
        await db.transaction(async (tx) => {
            const [conversation] = await tx
                .select()
                .from(conversations)
                .where(forConversation(key))
                .limit(1);
            if (!conversation) throw new Error('Missing conversation for usage accounting');

            const delta = {
                inputTokens: Math.max(0, total.input - conversation.accountedInput),
                outputTokens: Math.max(0, total.output - conversation.accountedOutput),
                cacheReadTokens: Math.max(0, total.cacheRead - conversation.accountedCacheRead),
            };
            await addUsage(tx, userId, accountChatId, week, delta);
            // Attribute cost to the originating chat, not the owner of a shared budget.
            const costDelta = total.costUsd - (conversation.accountedCostUsd ?? total.costUsd);
            await addChatCost(tx, key.chatId, week, costDelta);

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

    async function recordStandalone(
        chatId: number,
        userId: number,
        tokens: Pick<Usage, 'input' | 'output' | 'cacheRead'> & {
            cost?: Pick<Usage['cost'], 'total'>;
        },
    ) {
        const accountChatId = await chatAccount(chatId);
        const week = weekStart();
        const delta = {
            inputTokens: tokens.input,
            outputTokens: tokens.output,
            cacheReadTokens: tokens.cacheRead,
        };
        await db.transaction(async (tx) => {
            await addUsage(tx, userId, accountChatId, week, delta);
            await addChatCost(tx, chatId, week, tokens.cost?.total ?? 0);
        });
    }

    return {
        permits,
        reconcile,
        start: setPending,
        abandon: (key: AgentKey) => setPending(key, null),
        record,
        recordStandalone,
        status,
    };
}
export type Budgets = ReturnType<typeof createBudgets>;
