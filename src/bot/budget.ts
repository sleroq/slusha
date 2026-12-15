import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Usage } from '@earendil-works/pi-ai';
import type { UsageState } from '@earendil-works/pi-durable';
import type { Db } from '../db/client';
import { chatCosts, chats, events, usage } from '../db/schema';
import { findBusinessChat, isBusinessChatId } from './business';

export type BudgetLimits = { user?: number; chat?: number };

function weekStart(now = new Date()) {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
    return day.toISOString().slice(0, 10);
}

export function totals(state: UsageState) {
    const result = { input: 0, output: 0, cacheRead: 0, costUsd: 0 };
    for (const counter of [...Object.values(state.models), ...Object.values(state.tools)]) {
        result.input += counter.input;
        result.output += counter.output;
        result.cacheRead += counter.cacheRead;
        result.costUsd += counter.cost.total;
    }
    return result;
}

async function chatAccount(db: Db, chatId: number) {
    if (!isBusinessChatId(chatId)) return chatId;
    const business = await findBusinessChat(db, chatId);
    if (!business) throw new Error('Missing business chat for usage accounting');
    return business.ownerChatId;
}

export async function usageAccount(db: Db, chatId: number, userId: number) {
    const accountChatId = await chatAccount(db, chatId);
    return { userId, chatId, accountChatId, week: weekStart() };
}

export async function addUsage(
    db: Pick<Db, 'insert'>,
    account: Awaited<ReturnType<typeof usageAccount>>,
    delta: { inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number },
) {
    const { userId, chatId, accountChatId, week } = account;
    const { costUsd, ...tokens } = delta;
    await db
        .insert(usage)
        .values([
            { accountType: 'user', accountId: userId, weekStart: week, ...tokens },
            { accountType: 'chat', accountId: accountChatId, weekStart: week, ...tokens },
        ])
        .onConflictDoUpdate({
            target: [usage.accountType, usage.accountId, usage.weekStart],
            set: {
                inputTokens: sql`${usage.inputTokens} + ${delta.inputTokens}`,
                outputTokens: sql`${usage.outputTokens} + ${delta.outputTokens}`,
                cacheReadTokens: sql`${usage.cacheReadTokens} + ${delta.cacheReadTokens}`,
            },
        });

    // Attribute cost to the originating chat, not the owner of a shared budget.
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

    async function status(chatId: number, userId: number) {
        const accountId = limits.chat === undefined ? chatId : await chatAccount(db, chatId);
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

    async function recordStandalone(
        chatId: number,
        userId: number,
        tokens: Pick<Usage, 'input' | 'output' | 'cacheRead'> & {
            cost?: Pick<Usage['cost'], 'total'>;
        },
    ) {
        const account = await usageAccount(db, chatId, userId);
        await db.transaction((tx) =>
            addUsage(tx, account, {
                inputTokens: tokens.input,
                outputTokens: tokens.output,
                cacheReadTokens: tokens.cacheRead,
                costUsd: tokens.cost?.total ?? 0,
            }),
        );
    }

    return { permits, recordStandalone, status };
}
export type Budgets = ReturnType<typeof createBudgets>;
