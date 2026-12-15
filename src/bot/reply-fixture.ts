import { eq } from 'drizzle-orm';
import type { Db } from '../db/client';
import { events, pendingChatReplies } from '../db/schema';
import type { createConversationHandler } from './conversation';

// Run the same due callback as the polling worker without a wall-clock sleep.
export async function flushReply(
    db: Db,
    handler: ReturnType<typeof createConversationHandler>,
    updateId: number,
) {
    const [pending] = await db
        .select({
            chatId: pendingChatReplies.chatId,
            topicId: pendingChatReplies.topicId,
            dueAt: pendingChatReplies.dueAt,
        })
        .from(pendingChatReplies)
        .innerJoin(events, eq(events.id, pendingChatReplies.eventId))
        .where(eq(events.updateId, updateId));
    if (pending)
        await handler.processDueReply(
            { chatId: pending.chatId, topicId: pending.topicId },
            pending.dueAt,
        );
}
