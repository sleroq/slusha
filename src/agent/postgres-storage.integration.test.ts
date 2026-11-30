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
