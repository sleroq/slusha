import { describe, expect, test } from 'bun:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
    createExpectAssertions,
    createStorageConformance,
} from '@earendil-works/pi-durable/testing';
import postgres from 'postgres';
import { PostgresStorage } from './postgres-storage';

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)('PostgresStorage conforms to pi-durable Storage contract', () => {
    const cases = createStorageConformance({
        assertions: createExpectAssertions(expect),
        async withStorage(use) {
            if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');
            const schema = `pi_conformance_${crypto.randomUUID().replaceAll('-', '')}`;
            const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
            await admin.unsafe(`CREATE SCHEMA ${schema}`);
            const url = new URL(databaseUrl);
            url.searchParams.set('options', `-c search_path=${schema}`);
            const sql = postgres(url.toString(), { max: 4, onnotice: () => {} });
            let storage: PostgresStorage | undefined;

            try {
                storage = await PostgresStorage.open(sql);
                await use(storage);
            } finally {
                if (storage) await storage.close(BACKGROUND_CONTEXT).catch(() => {});
                await sql.end();
                await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
                await admin.end();
            }
        },
    });

    for (const testCase of cases) {
        test(testCase.name, () => testCase.run(), 30_000);
    }
});

test.skipIf(!databaseUrl)(
    'retention respects heads, active work, forks and terminal ages',
    async () => {
        if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');

        const schema = `pi_retention_${crypto.randomUUID().replaceAll('-', '')}`;
        const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
        await admin.unsafe(`CREATE SCHEMA ${schema}`);
        const url = new URL(databaseUrl);
        url.searchParams.set('options', `-c search_path=${schema}`);
        const sql = postgres(url.toString(), { max: 2, onnotice: () => {} });
        let storage: PostgresStorage | undefined;
        try {
            storage = await PostgresStorage.open(sql);
            await sql`INSERT INTO pi_conversations (id, record) VALUES (1, '{"id":1}'), (2, '{"id":2}'), (3, '{"id":3}'), (4, '{"id":4,"parent":{"conversationId":3,"at":30}}')`;
            await sql`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES
            (10, 1, NULL, 1, '{}'), (11, 1, 11, 2, '{}'),
            (20, 2, NULL, 3, '{}'), (21, 2, 21, 4, '{}'),
            (30, 3, NULL, 5, '{}'), (31, 3, 31, 6, '{}')`;
            await sql`INSERT INTO pi_tasks (id, conversation_id, kind, status, abort_requested, background, record, updated_at) VALUES
            (40, 2, 'x', 'running', false, false, '{}', '2020-01-01'),
            (41, 1, 'x', 'terminal', false, false, '{}', '2020-01-01'),
            (42, 1, 'x', 'terminal', false, false, '{}', '2030-01-01'),
            (43, 2, 'x', 'terminal', false, false, '{}', '2020-01-01')`;
            await sql`INSERT INTO pi_submissions (id, conversation_id, status, record, updated_at) VALUES
            (50, 1, 'done', '{}', '2020-01-01'), (51, 1, 'done', '{}', '2030-01-01'), (52, 1, 'queued', '{}', '2020-01-01')`;
            await storage.retain(new Date('2025-01-01'), BACKGROUND_CONTEXT);
            expect(
                (await sql`SELECT id FROM pi_entries ORDER BY id`).map((row) => Number(row.id)),
            ).toEqual([10, 11, 20, 21, 30, 31]);
            expect(
                (await sql`SELECT id FROM pi_tasks ORDER BY id`).map((row) => Number(row.id)),
            ).toEqual([40, 42, 43]);
            expect(
                (await sql`SELECT id FROM pi_submissions ORDER BY id`).map((row) => Number(row.id)),
            ).toEqual([51, 52]);
            await sql`DELETE FROM pi_submissions WHERE id = 52`;
            await storage.retain(new Date('2025-01-01'), BACKGROUND_CONTEXT);
            expect(
                (await sql`SELECT id FROM pi_entries ORDER BY id`).map((row) => Number(row.id)),
            ).toEqual([11, 20, 21, 30, 31]);
        } finally {
            if (storage) await storage.close(BACKGROUND_CONTEXT);
            await sql.end();
            await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
            await admin.end();
        }
    },
);
