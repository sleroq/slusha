import { expect, test } from 'bun:test';
import postgres from 'postgres';
import { createDb } from './client';
import { events } from './schema';
import { formatEventWithReply, visibleReplySources } from '../bot/events';

const databaseUrl = process.env.TEST_DATABASE_URL;

test.skipIf(!databaseUrl)('migration backfills search, topics and business usage', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');

    const schema = `migration_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    const url = new URL(databaseUrl);
    url.searchParams.set('options', `-c search_path=${schema}`);
    const sql = postgres(url.toString(), { max: 1, onnotice: () => {} });
    try {
        const journal = await Bun.file(`${import.meta.dir}/migrations/meta/_journal.json`).json();
        for (const { tag } of journal.entries.slice(0, 13)) {
            const migration = await Bun.file(`${import.meta.dir}/migrations/${tag}.sql`).text();
            for (const statement of migration.split('--> statement-breakpoint'))
                await sql.unsafe(statement);
        }

        await sql`INSERT INTO events (chat_id, message_id, kind, payload, occurred_at) VALUES
            (1, 10, 'message', ${sql.json({ is_automatic_forward: true, telegramSummary: 'top needle' })}, now()),
            (1, 11, 'edit', ${sql.json({ message: { is_automatic_forward: true, telegramSummary: 'nested needle' } })}, now()),
            (1, 12, 'message', ${sql.json({ text: 'ordinary' })}, now())`;
        await sql`INSERT INTO business_connections (id, user_id, user_chat_id, is_enabled, connected_at, updated_at) VALUES ('x', 7, 70, true, now(), now())`;
        await sql`INSERT INTO business_chats (chat_id, business_connection_id, owner_user_id, peer_chat_id) VALUES (-1000000000000000, 'x', 7, 10), (-1000000000000001, 'x', 7, 11)`;
        await sql`INSERT INTO usage (account_type, account_id, week_start, input_tokens) VALUES ('chat', 70, '2026-01-05', 5), ('chat', -1000000000000000, '2026-01-05', 10), ('chat', -1000000000000001, '2026-01-05', 20)`;

        const migration = await Bun.file(
            `${import.meta.dir}/migrations/0013_retention_search.sql`,
        ).text();
        for (const statement of migration.split('--> statement-breakpoint'))
            await sql.unsafe(statement);

        const rows =
            await sql`SELECT message_id, topic_id, search_text FROM events ORDER BY message_id`;
        expect(rows.map((row) => Number(row.topic_id))).toEqual([10, 11, 0]);
        expect(rows[0]?.search_text).toContain('top needle');
        expect(rows[1]?.search_text).toContain('nested needle');
        const usage = await sql`SELECT account_id, input_tokens FROM usage`;
        expect(usage.map((row) => [Number(row.account_id), Number(row.input_tokens)])).toEqual([
            [70, 35],
        ]);
        expect((await sql`SELECT to_regclass('summaries') AS name`)[0]?.name).toBeNull();

        const client = createDb(url.toString());
        try {
            function source(id: number, userId: number, text: string) {
                return {
                    message_id: id,
                    chat: { id: 1 },
                    from: { id: userId, first_name: 'Author' },
                    text,
                };
            }
            function reply(id: number, sourceMessage: ReturnType<typeof source>) {
                return {
                    message_id: id,
                    chat: { id: 1 },
                    text: 'reply',
                    reply_to_message: sourceMessage,
                };
            }

            await client.db.insert(events).values([
                {
                    chatId: 1,
                    messageId: 21,
                    kind: 'message',
                    payload: reply(21, source(101, 2, 'visible')),
                    occurredAt: new Date(),
                },
                {
                    chatId: 1,
                    messageId: 22,
                    kind: 'message',
                    payload: reply(22, source(102, 3, 'hidden')),
                    occurredAt: new Date(),
                },
                {
                    chatId: 1,
                    messageId: 23,
                    kind: 'message',
                    payload: reply(23, source(103, 4, 'opted out')),
                    occurredAt: new Date(),
                },
                {
                    chatId: 1,
                    messageId: 24,
                    kind: 'message',
                    payload: reply(24, source(104, 5, '/command')),
                    occurredAt: new Date(),
                },
                {
                    chatId: 1,
                    messageId: 102,
                    kind: 'edit',
                    payload: {},
                    occurredAt: new Date(),
                    optedOut: true,
                },
            ]);
            await sql`INSERT INTO opt_outs (chat_id, user_id) VALUES (1, 4)`;
            const all = await client.db.select().from(events);
            const replies = all.filter(
                (row) => row.messageId !== null && row.messageId >= 21 && row.messageId <= 24,
            );
            const visible = await visibleReplySources(client.db, replies);
            expect(replies.map((row) => visible.has(row))).toEqual([true, false, false, false]);
            expect(
                await formatEventWithReply(client.db, replies[0]!, undefined, visible),
            ).toContain('visible');
            expect(
                await formatEventWithReply(client.db, replies[1]!, undefined, visible),
            ).not.toContain('hidden');
        } finally {
            await client.close();
        }
    } finally {
        await sql.end();
        await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
        await admin.end();
    }
});
