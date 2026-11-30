import { isValidTraceId } from '@opentelemetry/api';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client';
import { replyTraces } from '../db/schema';

export async function findReplyTrace(db: Db, chatId: number, messageId: number) {
    const [row] = await db
        .select({ traceId: replyTraces.traceId })
        .from(replyTraces)
        .where(and(eq(replyTraces.chatId, chatId), eq(replyTraces.messageId, messageId)))
        .limit(1);
    return row?.traceId;
}

export async function recordReplyTraces(
    db: Pick<Db, 'insert'>,
    chatId: number,
    messageIds: readonly number[],
    traceId: string | undefined,
) {
    if (!traceId || !isValidTraceId(traceId) || !messageIds.length) return;
    await db
        .insert(replyTraces)
        .values(messageIds.map((messageId) => ({ chatId, messageId, traceId })));
}
