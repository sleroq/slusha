import { and, asc, desc, eq, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../db/client';
import { events } from '../db/schema';
import { messageRef, storedMessage, type Event } from './events';

const messageEvent = sql`${events.kind} in ('message', 'bot_message')`;
const replyId = sql`${events.payload}->'reply_to_message'->>'message_id'`;
const burstSeconds = 30;
const exchangeSeconds = 90;
const burstMax = 3;

type MessageEvent = Event & { messageId: number };
type Direction = 'before' | 'after';

function hasMessageId(row: Event): row is MessageEvent {
    return row.messageId !== null;
}

function replyParent(row: MessageEvent) {
    const { chat, reply_to_message: parent } = storedMessage.parse(row.payload);
    return parent?.chat?.id === (chat?.id ?? row.chatId) ? parent?.message_id : undefined;
}

function human(row: MessageEvent) {
    const message = storedMessage.parse(row.payload);
    if (row.kind === 'message' && message.from && !message.from.is_bot && !message.sender_chat)
        return row.userId ?? undefined;
}

function hasExplicitReply(row: MessageEvent) {
    const { reply_to_message, external_reply } = storedMessage.parse(row.payload);
    return reply_to_message !== undefined || external_reply !== undefined;
}

function canContinue(row: MessageEvent, lead: MessageEvent, author: number) {
    const age = row.occurredAt.getTime() - lead.occurredAt.getTime();
    return human(row) === author && !hasExplicitReply(row) && age <= burstSeconds * 1000;
}

export async function resolveReplyBranch(
    db: Db,
    scope: SQL | undefined,
    anchorId: number,
    limit: number,
) {
    const messages = and(scope, messageEvent, sql`${events.messageId} is not null`);

    async function find(id: number) {
        const [row] = await db
            .select()
            .from(events)
            .where(and(messages, eq(events.messageId, id)))
            .orderBy(asc(events.id))
            .limit(1);
        return row && hasMessageId(row) ? row : undefined;
    }

    async function nearby(row: MessageEvent, direction: Direction, seconds: number, limit: number) {
        const before = direction === 'before';
        const bound = new Date(row.occurredAt.getTime() + (before ? -1 : 1) * seconds * 1000);
        const order = before ? desc : asc;
        const rows = await db
            .select()
            .from(events)
            .where(
                and(
                    messages,
                    before
                        ? sql`${events.occurredAt} >= ${bound.toISOString()} and (${events.occurredAt}, ${events.id}) < (${row.occurredAt.toISOString()}, ${row.id})`
                        : sql`${events.occurredAt} <= ${bound.toISOString()} and (${events.occurredAt}, ${events.id}) > (${row.occurredAt.toISOString()}, ${row.id})`,
                ),
            )
            .orderBy(order(events.occurredAt), order(events.id))
            .limit(limit);
        return rows.filter(hasMessageId);
    }

    const inferredParents = new Map<number, number>();
    const inferredChildren = new Map<number, MessageEvent>();

    // A reply followed by a short same-author burst is only a candidate. The other
    // participant must reply to the burst, and replies must make up at least half
    // of the nearby turns between the two people. A burst counts as one turn.
    async function inferAfter(lead: MessageEvent) {
        const author = human(lead);
        const parentId = replyParent(lead);
        if (author === undefined || parentId === undefined) return;
        const after = await nearby(lead, 'after', exchangeSeconds, burstMax + 1);
        const burst: MessageEvent[] = [];
        for (const row of after.slice(0, burstMax)) {
            if (!canContinue(row, lead, author)) break;
            burst.push(row);
        }
        const confirmation = after[burst.length];
        if (!confirmation) return;
        const target = replyParent(confirmation);
        if (!burst.some((row) => row.messageId === target)) return;
        const peer = human(confirmation);
        if (peer === undefined || peer === author) return;
        const parent = await find(parentId);
        if (!parent || human(parent) !== peer) return;

        const prior = await nearby(lead, 'before', exchangeSeconds, 8);
        const pair = prior.filter((row) => human(row) === author || human(row) === peer);
        const authors = new Map(pair.map((row) => [row.messageId, human(row)]));
        const priorReplies = pair.filter((row) => {
            const target = replyParent(row);
            const targetAuthor = target === undefined ? undefined : authors.get(target);
            return targetAuthor !== undefined && targetAuthor !== human(row);
        }).length;
        if ((priorReplies + 2) * 2 < pair.length + 3) return;

        let previous = lead;
        for (const row of burst) {
            inferredParents.set(row.messageId, previous.messageId);
            inferredChildren.set(previous.messageId, row);
            previous = row;
        }
    }

    async function inferAt(row: MessageEvent) {
        const author = human(row);
        if (inferredParents.has(row.messageId) || author === undefined) return;
        if (replyParent(row) !== undefined) return inferAfter(row);
        if (hasExplicitReply(row)) return;
        for (const previous of await nearby(row, 'before', burstSeconds, burstMax)) {
            if (human(previous) !== author) break;
            if (hasExplicitReply(previous)) {
                await inferAfter(previous);
                break;
            }
        }
    }

    const anchor = await find(anchorId);
    if (!anchor)
        throw new Error(`Message ${messageRef(anchorId)} is not available in this conversation`);

    const selected = new Map([[anchorId, anchor]]);
    // Keep the leading path, but never expand the other children of an ancestor:
    // an old root can have several unrelated reply branches.
    for (let row = anchor; selected.size < limit;) {
        const explicit = replyParent(row);
        if (explicit === undefined) await inferAt(row);
        const parentId = explicit ?? inferredParents.get(row.messageId);
        if (parentId === undefined || selected.has(parentId)) break;
        const parent = await find(parentId);
        if (!parent) break;
        selected.set(parentId, parent);
        row = parent;
    }

    const descendants = [anchor];
    for (const row of descendants) {
        if (selected.size === limit) break;
        await inferAt(row);
        const children = await db
            .select()
            .from(events)
            .where(
                and(
                    messages,
                    sql`${replyId} = ${String(row.messageId)}`,
                    sql`${events.payload}->'reply_to_message'->'chat'->>'id' = coalesce(${events.payload}->'chat'->>'id', ${events.chatId}::text)`,
                ),
            )
            .orderBy(asc(events.id))
            .limit(limit);
        const continuation = inferredChildren.get(row.messageId);
        if (continuation) children.unshift(continuation);
        for (const child of children.filter(hasMessageId)) {
            if (selected.has(child.messageId)) continue;
            selected.set(child.messageId, child);
            descendants.push(child);
            if (selected.size === limit) break;
        }
    }
    const rows = [...selected.values()].sort(
        (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.id - b.id,
    );
    return { rows, inferredParents };
}
