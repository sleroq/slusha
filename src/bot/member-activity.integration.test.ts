import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { createDb } from '../db/client';
import { events, optOuts, users } from '../db/schema';
import { readMemberActivity } from './member-activity';

const databaseUrl = process.env.TEST_DATABASE_URL;

test.skipIf(!databaseUrl)(
    'ranks observed group activity without counting hidden or non-user events',
    async () => {
        const schema = `member_activity_test_${crypto.randomUUID().replaceAll('-', '')}`;
        const admin = postgres(databaseUrl!, { onnotice: () => {} });
        const url = new URL(databaseUrl!);
        url.searchParams.set('options', `-c search_path=${schema}`);
        const { db, close } = createDb(url.toString());
        try {
            await admin.unsafe(`CREATE SCHEMA ${schema}`);
            await migrate(db, {
                migrationsFolder: join(import.meta.dir, '../db/migrations'),
                migrationsSchema: schema,
            });
            await db.insert(users).values([
                { id: 1, firstName: 'Alex|A', username: 'alex', info: {} },
                { id: 2, firstName: 'Blair', info: {} },
                { id: 3, firstName: 'OptedOut', info: {} },
                { id: 4, firstName: 'Bot', info: {} },
            ]);
            const chatId = -1;
            await db.insert(optOuts).values({ chatId, userId: 3 });
            function at(daysAgo: number) {
                return new Date(Date.now() - daysAgo * 86_400_000);
            }
            const message = {
                chatId,
                kind: 'message',
                payload: { text: 'hello' },
                occurredAt: at(1),
            };
            await db.insert(events).values([
                { ...message, messageId: 1, userId: 1 },
                { ...message, messageId: 1, userId: 1 },
                { ...message, messageId: 2, userId: 1, topicId: 9, occurredAt: at(10) },
                { ...message, messageId: 3, userId: 2 },
                { ...message, messageId: 4, userId: 3 },
                { ...message, messageId: 5, userId: 4, payload: { from: { is_bot: true } } },
                { ...message, messageId: 6, userId: 2, kind: 'edit' },
                { ...message, messageId: 7, userId: 2, payload: { text: '/start@slusha_bot' } },
                { ...message, messageId: 8, userId: 2, payload: { new_chat_members: [{}] } },
                { ...message, messageId: 9, userId: 2, payload: { sender_chat: {} } },
                { ...message, messageId: 10, userId: 2, chatId: -2 },
                { ...message, messageId: 11, userId: 2, optedOut: true },
                { ...message, messageId: 12, userId: 2, occurredAt: at(40) },
            ]);

            const report = await readMemberActivity(db, chatId);
            expect(report).toContain('generated, read-only');
            expect(report).toContain('`~/members.md`, `~/memory.md`, or `~/agent.md`');
            expect(report).toContain('| Alex\\|A (@alex) | 1 | 2 | 2 |');
            expect(report).toContain('| Blair | 1 | 1 | 1 |');
            expect(report.indexOf('(@alex)')).toBeLessThan(report.indexOf('Blair'));
            expect(report).not.toContain('OptedOut');
            expect(report).not.toContain('| Bot |');
            expect(await readMemberActivity(db, -3)).toContain('No qualifying messages');
        } finally {
            await close();
            await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
            await admin.end();
        }
    },
);
