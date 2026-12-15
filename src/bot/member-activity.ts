import { and, countDistinct, desc, eq, gt, isNotNull, lte, max, notExists, sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import { events, optOuts, users } from '../db/schema';
import { serviceFields } from '../telegram/chat-events';
import { visibleEvents } from './events';

const dayMs = 24 * 60 * 60 * 1000;
const serviceKeys = sql.join(
    Object.keys(serviceFields.shape).map((field) => sql`${field}`),
    sql`, `,
);

function tableCell(value: string) {
    return value
        .replaceAll(/\s+/g, ' ')
        .trim()
        .replaceAll(/[\\|*_[\]`<>]/g, '\\$&');
}

export async function readMemberActivity(db: Db, chatId: number) {
    const now = new Date();
    const weekStart = new Date(now.getTime() - 7 * dayMs);
    const monthStart = new Date(now.getTime() - 30 * dayMs);
    const recent =
        sql`count(distinct ${events.messageId}) filter (where ${gt(events.occurredAt, weekStart)})`.mapWith(
            Number,
        );
    const total = countDistinct(events.messageId);
    const activeDays = sql`count(distinct (${events.occurredAt} at time zone 'UTC')::date)`.mapWith(
        Number,
    );
    const lastActivity = max(events.occurredAt);
    const rows = await db
        .select({
            firstName: users.firstName,
            username: users.username,
            recent,
            total,
            activeDays,
            lastActivity,
        })
        .from(events)
        .innerJoin(users, eq(users.id, events.userId))
        .where(
            and(
                eq(events.chatId, chatId),
                eq(events.kind, 'message'),
                isNotNull(events.messageId),
                gt(events.occurredAt, monthStart),
                lte(events.occurredAt, now),
                visibleEvents,
                notExists(
                    db
                        .select({ id: optOuts.userId })
                        .from(optOuts)
                        .where(
                            and(
                                eq(optOuts.chatId, events.chatId),
                                eq(optOuts.userId, events.userId),
                            ),
                        ),
                ),
                sql`(${events.payload}->'from'->>'is_bot') is distinct from 'true'`,
                sql`not (${events.payload} ? 'sender_chat')`,
                sql`not (${events.payload} ?| array[${serviceKeys}]::text[])`,
                sql`coalesce(${events.payload}->>'text', ${events.payload}->>'caption', '') !~* '^/[a-z_]+(@[a-z0-9_]+)?([[:space:]]|$)'`,
            ),
        )
        .groupBy(users.id)
        .orderBy(desc(total), desc(recent), desc(lastActivity), users.id)
        .limit(20);

    const lines = [
        '# Group member activity',
        '',
        'This is a generated, read-only file. Put edits and notes in `~/members.md`, `~/memory.md`, or `~/agent.md` in the writable workspace instead.',
        '',
        'Top 20 by messages observed by Slusha across this group in the last 30 days. This is not a member roster. Active days and last activity use UTC.',
        '',
    ];
    if (rows.length === 0) lines.push('No qualifying messages observed in the last 30 days.');
    else {
        lines.push(
            '| Member | Messages (7 days) | Messages (30 days) | Active days (30 days) | Last activity (UTC) |',
            '| --- | ---: | ---: | ---: | --- |',
        );
        for (const row of rows) {
            const name = tableCell(row.firstName);
            const label = row.username ? `${name} (@${tableCell(row.username)})` : name;
            const lastSeen = row.lastActivity?.toISOString().slice(0, 16).replace('T', ' ') ?? '—';
            lines.push(
                `| ${label} | ${row.recent} | ${row.total} | ${row.activeDays} | ${lastSeen} |`,
            );
        }
    }
    return `${lines.join('\n')}\n`;
}
