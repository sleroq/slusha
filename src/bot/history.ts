import { and, asc, desc, eq, gt, gte, ilike, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import type { AgentKey, HistoryQuery } from '../agent';
import type { Db } from '../db/client';
import { events } from '../db/schema';
import { lookupStickerLabels } from '../stickers';
import { isBusinessChatId } from './business';
import {
    eventStickerIds,
    formatHistoryEvent,
    messageRef,
    parseMessageRef,
    visibleEvents,
    visibleReplySources,
    type Event,
} from './events';
import { resolveReplyBranch } from './reply-branch';

const defaultLimit = 30;
const defaultAroundLimit = 20;
const maxLimit = 100;

function escapeLike(value: string) {
    return value.replace(/[\\%_]/g, '\\$&');
}

function parseTimestamp(label: string, value: string): Date {
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) {
        throw new Error(`Invalid ${label} timestamp "${value}"; use ISO-8601 format`);
    }
    return new Date(parsed);
}

function clampLimit(requested: number | undefined, fallback: number): number {
    if (requested === undefined) return fallback;
    return Math.min(maxLimit, Math.max(1, Math.trunc(requested)));
}

async function resolveAnchorEventId(
    db: Db,
    key: AgentKey,
    targetRef: string,
    edge: 'first' | 'last',
): Promise<number> {
    const messageId = parseMessageRef(targetRef);
    const [row] = await db
        .select({ id: events.id })
        .from(events)
        .where(
            and(
                eq(events.chatId, key.chatId),
                eq(events.topicId, key.topicId),
                eq(events.messageId, messageId),
                visibleEvents,
            ),
        )
        .orderBy(edge === 'first' ? asc(events.id) : desc(events.id))
        .limit(1);
    if (!row) throw new Error(`Message ${targetRef} is not available in this conversation`);
    return row.id;
}

function buildAuthorFilter(author: string): SQL | undefined {
    const pattern = `%${escapeLike(author)}%`;
    return or(
        sql`${events.payload}->'from'->>'first_name' ILIKE ${pattern}`,
        sql`${events.payload}->'from'->>'username' ILIKE ${pattern}`,
        sql`${events.payload}->'sender_chat'->>'title' ILIKE ${pattern}`,
        sql`${events.payload}->'message'->'from'->>'first_name' ILIKE ${pattern}`,
        sql`${events.payload}->'message'->'from'->>'username' ILIKE ${pattern}`,
        sql`${events.payload}->'user'->>'first_name' ILIKE ${pattern}`,
        sql`${events.payload}->'user'->>'username' ILIKE ${pattern}`,
    );
}

function firstMessageRef(rows: readonly Event[]): string | undefined {
    for (const row of rows) {
        if (row.messageId !== null) return messageRef(row.messageId);
    }
    return undefined;
}

function lastMessageRef(rows: readonly Event[]): string | undefined {
    for (let index = rows.length - 1; index >= 0; index--) {
        const messageId = rows[index]?.messageId;
        if (messageId !== null && messageId !== undefined) return messageRef(messageId);
    }
    return undefined;
}

async function formatResult(db: Db, rows: readonly Event[], hints: readonly string[]) {
    if (rows.length === 0) return '';
    const [stickerLabels, replySources] = await Promise.all([
        lookupStickerLabels(db, eventStickerIds(rows)),
        visibleReplySources(db, rows),
    ]);
    const lines = await Promise.all(
        rows.map((row) => formatHistoryEvent(db, row, stickerLabels, replySources)),
    );
    return [...lines, ...hints].join('\n');
}

const nonCommandEvent = sql`not (
    ${events.kind} = 'message'
    and coalesce(${events.payload}->>'text', ${events.payload}->>'caption', '') ~* '^/[a-z_]+(@[a-z0-9_]+)?([[:space:]]|$)'
)`;

export function historyScope(key: AgentKey) {
    return and(
        eq(events.chatId, key.chatId),
        eq(events.topicId, key.topicId),
        visibleEvents,
        isBusinessChatId(key.chatId) ? undefined : nonCommandEvent,
    );
}

export async function searchHistory(db: Db, key: AgentKey, input: HistoryQuery): Promise<string> {
    if (input.aroundRef && (input.beforeRef || input.afterRef)) {
        throw new Error('aroundRef cannot be combined with beforeRef or afterRef');
    }

    const filters: (SQL | undefined)[] = [historyScope(key)];

    if (input.branchRef !== undefined) {
        if (
            [
                input.aroundRef,
                input.beforeRef,
                input.afterRef,
                input.query,
                input.author,
                input.since,
                input.until,
            ].some((value) => value !== undefined)
        ) {
            throw new Error('branchRef can only be combined with limit');
        }
        const limit = clampLimit(input.limit, defaultLimit);
        const { rows, inferredParents } = await resolveReplyBranch(
            db,
            and(...filters),
            parseMessageRef(input.branchRef),
            limit,
        );
        const labels = await lookupStickerLabels(db, eventStickerIds(rows));
        // Branch rows already show their explicit connections. Don't quote a
        // reply snapshot here: its original may be outside the visible scope.
        const lines = await Promise.all(
            rows.map(async (row) => {
                const line = await formatHistoryEvent(db, row, labels, new Map());
                const parent = inferredParents.get(row.messageId);
                return parent === undefined
                    ? line
                    : `${line} [inferred follow-up to ${messageRef(parent)}]`;
            }),
        );
        if (rows.length === limit)
            lines.push(
                '[Branch limited to this many messages; raise limit or choose a more specific branchRef.]',
            );
        return lines.join('\n');
    }

    const queryText = input.query?.trim() ?? '';
    if (queryText) {
        const pattern = `%${escapeLike(queryText)}%`;
        filters.push(ilike(events.searchText, pattern));
    }

    const author = input.author?.trim().replace(/^@+/, '') ?? '';
    if (author) filters.push(buildAuthorFilter(author));

    if (input.since) filters.push(gte(events.occurredAt, parseTimestamp('since', input.since)));
    if (input.until) filters.push(lte(events.occurredAt, parseTimestamp('until', input.until)));

    if (input.aroundRef) {
        const limit = clampLimit(input.limit, defaultAroundLimit);
        const anchorId = await resolveAnchorEventId(db, key, input.aroundRef, 'first');
        const beforeTarget = Math.floor((limit - 1) / 2) + 1;
        const afterTarget = limit - beforeTarget;

        const beforeFetched = await db
            .select()
            .from(events)
            .where(and(...filters, lte(events.id, anchorId)))
            .orderBy(desc(events.id))
            .limit(beforeTarget + 1);
        const afterFetched =
            afterTarget > 0
                ? await db
                      .select()
                      .from(events)
                      .where(and(...filters, gt(events.id, anchorId)))
                      .orderBy(asc(events.id))
                      .limit(afterTarget + 1)
                : [];

        const hasOlder = beforeFetched.length > beforeTarget;
        const hasNewer = afterFetched.length > afterTarget;
        const matched = [
            ...beforeFetched.slice(0, beforeTarget).reverse(),
            ...afterFetched.slice(0, afterTarget),
        ];

        const hints: string[] = [];
        const oldest = firstMessageRef(matched);
        const newest = lastMessageRef(matched);
        if (hasOlder && oldest)
            hints.push(`[Older messages exist; pass beforeRef="${oldest}" to load earlier]`);
        if (hasNewer && newest)
            hints.push(`[Newer messages exist; pass afterRef="${newest}" to load later]`);
        return formatResult(db, matched, hints);
    }

    const limit = clampLimit(input.limit, defaultLimit);
    if (input.beforeRef) {
        const messageId = parseMessageRef(input.beforeRef);
        const [exact] = await db
            .select({ id: events.id })
            .from(events)
            .where(
                and(
                    eq(events.chatId, key.chatId),
                    eq(events.topicId, key.topicId),
                    eq(events.messageId, messageId),
                    visibleEvents,
                ),
            )
            .orderBy(asc(events.id))
            .limit(1);
        filters.push(exact ? lt(events.id, exact.id) : lt(events.messageId, messageId));
    }
    if (input.afterRef) {
        const messageId = parseMessageRef(input.afterRef);
        const [exact] = await db
            .select({ id: events.id })
            .from(events)
            .where(
                and(
                    eq(events.chatId, key.chatId),
                    eq(events.topicId, key.topicId),
                    eq(events.messageId, messageId),
                    visibleEvents,
                ),
            )
            .orderBy(desc(events.id))
            .limit(1);
        filters.push(exact ? gt(events.id, exact.id) : gt(events.messageId, messageId));
    }

    const forward = Boolean(input.afterRef && !input.beforeRef);
    const fetched = await db
        .select()
        .from(events)
        .where(and(...filters))
        .orderBy(forward ? asc(events.id) : desc(events.id))
        .limit(limit + 1);

    const hasMore = fetched.length > limit;
    const matched = fetched.slice(0, limit);
    if (!forward) matched.reverse();

    const hints: string[] = [];
    if (hasMore) {
        if (forward) {
            const newest = lastMessageRef(matched);
            if (newest)
                hints.push(`[More newer messages exist; pass afterRef="${newest}" to continue]`);
        } else {
            const oldest = firstMessageRef(matched);
            if (oldest)
                hints.push(
                    `[More older messages exist; pass beforeRef="${oldest}" to load earlier]`,
                );
        }
    }

    return formatResult(db, matched, hints);
}
