import { and, desc, eq, gte, lt } from 'drizzle-orm';
import type { Db } from '../db/client';
import { events } from '../db/schema';
import {
    isOptedOut,
    messageText,
    storedMessage,
    visibleEvents,
    visibleReplySource,
    type Event,
} from './events';

type LinkMessage = Pick<
    ReturnType<typeof storedMessage.parse>,
    'text' | 'caption' | 'entities' | 'caption_entities'
>;

const maxLinksPerTurn = 5;

function normalizeHttpUrl(raw: string, allowBareDomain: boolean): string | undefined {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/^https?:\/\//i.test(trimmed)) {
        return trimmed.replace(/^https?:\/\//i, (scheme) => scheme.toLowerCase());
    }
    if (allowBareDomain && !/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
        return `https://${trimmed}`;
    }
    return undefined;
}

function messageLinks(message: LinkMessage): string[] {
    const text = messageText(message);
    const entities = message.text !== undefined ? message.entities : message.caption_entities;
    const links: string[] = [];
    for (const entity of entities ?? []) {
        let candidate: string | undefined;
        if (entity.type === 'url') {
            candidate = normalizeHttpUrl(
                text.slice(entity.offset, entity.offset + entity.length),
                true,
            );
        } else if (entity.type === 'text_link' && entity.url) {
            candidate = normalizeHttpUrl(entity.url, false);
        }
        if (candidate) links.push(candidate);
    }
    return links;
}

export async function requestedLinks(db: Db, event: Event) {
    if (event.kind !== 'message' || event.optedOut || event.userId === null) return [];

    const message = storedMessage.parse(event.payload);
    if (message.from?.is_bot || (await isOptedOut(db, event.chatId, event.userId))) {
        return [];
    }

    const candidates = [...messageLinks(message)];
    const reply = await visibleReplySource(db, event);
    if (reply) candidates.push(...messageLinks(reply.source));
    if (candidates.length === 0) {
        const recent = await db
            .select({ payload: events.payload })
            .from(events)
            .where(
                and(
                    eq(events.chatId, event.chatId),
                    eq(events.topicId, event.topicId),
                    eq(events.userId, event.userId),
                    eq(events.kind, 'message'),
                    lt(events.id, event.id),
                    gte(events.occurredAt, new Date(event.occurredAt.getTime() - 5 * 60_000)),
                    visibleEvents,
                ),
            )
            .orderBy(desc(events.id))
            .limit(2);
        for (const row of recent) {
            candidates.push(...messageLinks(storedMessage.parse(row.payload)));
        }
    }

    const unique = [...new Set(candidates)].slice(0, maxLinksPerTurn);
    return unique.map((url, index) => ({ ref: `link${event.id}_${index + 1}`, url }));
}
