import { expect, test } from 'bun:test';
import { GrammyError } from 'grammy';
import type { Update } from 'grammy/types';
import postgres from 'postgres';
import { createDb } from '../db/client';
import { createIngestion, type IngestionApi } from './ingestion';

const databaseUrl = process.env.TELEGRAM_TEST_DATABASE_URL;

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

async function until(condition: () => boolean | Promise<boolean>) {
    const deadline = performance.now() + 5000;
    while (!(await condition())) {
        if (performance.now() > deadline) throw new Error('Timed out waiting for ingestion');
        await Bun.sleep(10);
    }
}

function message(id: number, chat: number): Update {
    return {
        update_id: id,
        message: {
            message_id: id,
            date: 0,
            from: { id: 99, is_bot: false, first_name: 'Test' },
            chat: { id: chat, type: 'private', first_name: 'Test' },
            text: 'test',
        },
    };
}

test.skipIf(!databaseUrl)(
    'persists before acknowledgement, recovers pending work and sequences each chat',
    async () => {
        if (!databaseUrl) throw new Error('TELEGRAM_TEST_DATABASE_URL is required');
        const sql = postgres(databaseUrl, { max: 1 });
        const schema = `telegram_test_${Date.now()}`;
        await sql.unsafe(`CREATE SCHEMA ${schema}`);
        const url = new URL(databaseUrl);
        url.searchParams.set('options', `-c search_path=${schema}`);
        const { db, close } = createDb(url.toString());
        const gate = deferred();
        const seen: number[] = [];
        const errors: unknown[] = [];
        let ingestion: ReturnType<typeof createIngestion> | undefined;
        try {
            await sql.unsafe(
                `CREATE TABLE ${schema}.updates (id bigint PRIMARY KEY, payload jsonb NOT NULL, received_at timestamptz DEFAULT now(), status text DEFAULT 'pending')`,
            );
            const unsupported: Update = {
                update_id: 4,
                message: {
                    message_id: 4,
                    date: 0,
                    from: { id: 99, is_bot: false, first_name: 'Test' },
                    chat: { id: 10, type: 'private', first_name: 'Test' },
                    document: { file_id: 'svg', file_unique_id: 'svg', mime_type: 'image/svg+xml' },
                },
            };
            const batch = [message(1, 10), message(2, 10), message(3, 20), unsupported];
            let calls = 0;
            const offsets: (number | undefined)[] = [];
            const allowedUpdates: (string[] | undefined)[] = [];
            const api: IngestionApi = {
                async getUpdates(options, signal) {
                    offsets.push(options?.offset);
                    allowedUpdates.push(options?.allowed_updates);
                    calls++;
                    if (calls === 1) return batch;
                    if (calls === 2) {
                        const rows = await sql.unsafe(
                            `SELECT id FROM ${schema}.updates ORDER BY id`,
                        );
                        expect(rows.map((row) => Number(row.id))).toEqual([1, 2, 3, 4]);
                        expect(options?.offset).toBe(5);
                        return batch; // Telegram can redeliver; none may be scheduled twice.
                    }
                    await new Promise<void>((resolve) =>
                        signal?.addEventListener('abort', () => resolve(), { once: true }),
                    );
                    return [];
                },
            };
            ingestion = createIngestion({
                db,
                api,
                onError: (error) => errors.push(error),
                async processUpdate(update) {
                    seen.push(update.update_id);
                    if (update.update_id === 1) {
                        await gate.promise;
                        throw new Error('transient');
                    }
                },
            });
            await ingestion.start();
            await until(() => seen.includes(3) && calls >= 3);
            expect(seen).toEqual([1, 3]);
            gate.resolve();
            await until(() => errors.length > 0);
            await ingestion.stop();
            const beforeRestart = await sql.unsafe(
                `SELECT id, status FROM ${schema}.updates ORDER BY id`,
            );
            expect(beforeRestart.map((row) => [Number(row.id), row.status])).toEqual([
                [1, 'pending'],
                [2, 'pending'],
                [3, 'done'],
                [4, 'pending'],
            ]);
            expect(offsets.slice(0, 3)).toEqual([undefined, 5, 5]);
            expect(allowedUpdates).toEqual(
                offsets.map(() => [
                    'message',
                    'edited_message',
                    'channel_post',
                    'edited_channel_post',
                    'message_reaction',
                    'message_reaction_count',
                    'my_chat_member',
                    'chat_member',
                    'callback_query',
                    'inline_query',
                    'business_connection',
                    'business_message',
                    'edited_business_message',
                    'deleted_business_messages',
                ]),
            );

            const recovered: number[] = [];
            const deferredReplies: boolean[] = [];
            let resumeOffset: number | undefined;
            let resumeAllowedUpdates: string[] | undefined;
            ingestion = createIngestion({
                db,
                api: {
                    async getUpdates(options, signal) {
                        resumeOffset = options?.offset;
                        resumeAllowedUpdates = options?.allowed_updates;
                        await new Promise<void>((resolve) =>
                            signal?.addEventListener('abort', () => resolve(), { once: true }),
                        );
                        return [];
                    },
                },
                async processUpdate(update, context) {
                    recovered.push(update.update_id);
                    deferredReplies.push(context.deferReply);
                },
            });
            await ingestion.start();
            await until(async () => {
                const rows = await sql.unsafe(
                    `SELECT count(*)::int AS count FROM ${schema}.updates WHERE status = 'done'`,
                );
                return rows[0].count === 4;
            });
            expect(resumeOffset).toBe(5);
            expect(resumeAllowedUpdates).toEqual([
                'message',
                'edited_message',
                'channel_post',
                'edited_channel_post',
                'message_reaction',
                'message_reaction_count',
                'my_chat_member',
                'chat_member',
                'callback_query',
                'inline_query',
                'business_connection',
                'business_message',
                'edited_business_message',
                'deleted_business_messages',
            ]);
            expect(recovered).toEqual([1, 2, 4]);
            // The unsupported document still carries context and can close a burst.
            expect(deferredReplies).toEqual([true, true, false]);
            await ingestion.stop();
        } finally {
            gate.resolve();
            await ingestion?.stop();
            await close();
            await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
            await sql.end();
        }
    },
);

test.skipIf(!databaseUrl)(
    'polling resets idle offsets and restarts from the newest received update',
    async () => {
        if (!databaseUrl) throw new Error('TELEGRAM_TEST_DATABASE_URL is required');
        const sql = postgres(databaseUrl, { max: 1 });
        const schema = `telegram_epoch_${Date.now()}`;
        await sql.unsafe(`CREATE SCHEMA ${schema}`);
        const url = new URL(databaseUrl);
        url.searchParams.set('options', `-c search_path=${schema}`);
        const { db, close } = createDb(url.toString());
        const realNow = Date.now;
        let ingestion: ReturnType<typeof createIngestion> | undefined;
        try {
            await sql.unsafe(
                `CREATE TABLE ${schema}.updates (id bigint PRIMARY KEY, payload jsonb NOT NULL, received_at timestamptz DEFAULT now(), status text DEFAULT 'pending')`,
            );
            await sql.unsafe(
                `INSERT INTO ${schema}.updates (id, payload, status) VALUES (900, '{}', 'done')`,
            );
            let calls = 0;
            const offsets: (number | undefined)[] = [];
            const seen: number[] = [];
            ingestion = createIngestion({
                db,
                api: {
                    async getUpdates(options, signal) {
                        offsets.push(options?.offset);
                        calls++;
                        if (calls === 1) {
                            const later = realNow() + 7 * 24 * 60 * 60 * 1000;
                            Date.now = () => later;
                            return [];
                        }
                        if (calls === 2) return [message(100, 10)];
                        await new Promise<void>((resolve) =>
                            signal?.addEventListener('abort', () => resolve(), { once: true }),
                        );
                        return [];
                    },
                },
                async processUpdate(update) {
                    seen.push(update.update_id);
                },
            });
            await ingestion.start();
            await until(() => calls >= 3 && seen.length === 1);
            expect(offsets.slice(0, 3)).toEqual([901, undefined, 101]);
            expect(seen).toEqual([100]);
            await ingestion.stop();
            Date.now = realNow;

            let restartOffset: number | undefined;
            let restarted = false;
            ingestion = createIngestion({
                db,
                api: {
                    async getUpdates(options, signal) {
                        restartOffset = options?.offset;
                        restarted = true;
                        await new Promise<void>((resolve) =>
                            signal?.addEventListener('abort', () => resolve(), { once: true }),
                        );
                        return [];
                    },
                },
                async processUpdate() {},
            });
            await ingestion.start();
            await until(() => restarted);
            expect(restartOffset).toBe(101);
        } finally {
            Date.now = realNow;
            await ingestion?.stop();
            await close();
            await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
            await sql.end();
        }
    },
);

test.skipIf(!databaseUrl)(
    '429 retry_after delays a queued update without blocking other chats',
    async () => {
        if (!databaseUrl) throw new Error('TELEGRAM_TEST_DATABASE_URL is required');
        const sql = postgres(databaseUrl, { max: 1 });
        const schema = `telegram_retry_${Date.now()}`;
        await sql.unsafe(`CREATE SCHEMA ${schema}`);
        const url = new URL(databaseUrl);
        url.searchParams.set('options', `-c search_path=${schema}`);
        const { db, close } = createDb(url.toString());
        let ingestion: ReturnType<typeof createIngestion> | undefined;
        try {
            await sql.unsafe(
                `CREATE TABLE ${schema}.updates (id bigint PRIMARY KEY, payload jsonb NOT NULL, received_at timestamptz DEFAULT now(), status text DEFAULT 'pending')`,
            );

            let polled = false;
            const attempts: number[] = [];
            const seen: number[] = [];
            ingestion = createIngestion({
                db,
                api: {
                    async getUpdates(_options, signal) {
                        if (!polled) {
                            polled = true;
                            return [message(1, 10), message(2, 10), message(3, 20)];
                        }
                        await new Promise<void>((resolve) =>
                            signal?.addEventListener('abort', () => resolve(), { once: true }),
                        );
                        return [];
                    },
                },
                async processUpdate(update) {
                    if (update.update_id === 1) {
                        attempts.push(performance.now());
                        if (attempts.length === 1)
                            throw new GrammyError(
                                'rate limited',
                                {
                                    ok: false,
                                    error_code: 429,
                                    description: 'Too Many Requests',
                                    parameters: { retry_after: 1 },
                                },
                                'sendMessage',
                                {},
                            );
                    }
                    seen.push(update.update_id);
                },
            });

            await ingestion.start();
            await until(() => seen.includes(3));
            expect(seen).not.toContain(2);
            await until(() => seen.includes(2));
            expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(990);
            expect(seen).toEqual([3, 1, 2]);
        } finally {
            await ingestion?.stop();
            await close();
            await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
            await sql.end();
        }
    },
);

test.skipIf(!databaseUrl)('polls and processes inline queries', async () => {
    if (!databaseUrl) throw new Error('TELEGRAM_TEST_DATABASE_URL is required');
    const sql = postgres(databaseUrl, { max: 1 });
    const schema = `telegram_inline_${crypto.randomUUID().replaceAll('-', '')}`;
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    const url = new URL(databaseUrl);
    url.searchParams.set('options', `-c search_path=${schema}`);
    const { db, close } = createDb(url.toString());
    let ingestion: ReturnType<typeof createIngestion> | undefined;
    try {
        await sql.unsafe(
            `CREATE TABLE ${schema}.updates (id bigint PRIMARY KEY, payload jsonb NOT NULL, received_at timestamptz DEFAULT now(), status text DEFAULT 'pending')`,
        );

        let seen = false;
        let polled = false;
        ingestion = createIngestion({
            db,
            api: {
                async getUpdates(options, signal) {
                    expect(options?.allowed_updates).toContain('inline_query');
                    if (!polled) {
                        polled = true;
                        return [
                            {
                                update_id: 1,
                                inline_query: {
                                    id: 'q',
                                    from: { id: 42, is_bot: false, first_name: 'Alice' },
                                    query: '@42 elf',
                                    offset: '',
                                },
                            },
                        ];
                    }
                    await new Promise<void>((resolve) =>
                        signal?.addEventListener('abort', () => resolve(), { once: true }),
                    );
                    return [];
                },
            },
            async processUpdate(update) {
                seen = update.inline_query?.query === '@42 elf';
            },
        });

        await ingestion.start();
        await until(() => seen);
    } finally {
        await ingestion?.stop();
        await close();
        await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
        await sql.end();
    }
});

test.skipIf(!databaseUrl)(
    'prunes old completed updates while retaining pending updates and the newest offset anchor',
    async () => {
        if (!databaseUrl) throw new Error('TELEGRAM_TEST_DATABASE_URL is required');
        const sql = postgres(databaseUrl, { max: 1 });
        const schema = `telegram_prune_${crypto.randomUUID().replaceAll('-', '')}`;
        await sql.unsafe(`CREATE SCHEMA ${schema}`);
        const url = new URL(databaseUrl);
        url.searchParams.set('options', `-c search_path=${schema}`);
        const { db, close } = createDb(url.toString());
        let ingestion: ReturnType<typeof createIngestion> | undefined;

        try {
            await sql.unsafe(
                `CREATE TABLE ${schema}.updates (id bigint PRIMARY KEY, payload jsonb NOT NULL, received_at timestamptz DEFAULT now(), status text DEFAULT 'pending')`,
            );
            await sql.unsafe(
                `INSERT INTO ${schema}.updates (id, payload, received_at, status) VALUES
                    (1, '{"update_id":1}', now() - interval '3 days', 'done'),
                    (2, '{"update_id":2}', now() - interval '2 days', 'done'),
                    (3, '{"update_id":3}', now() - interval '2 days', 'pending'),
                    (4, '{"update_id":4}', now() - interval '2 days', 'done')`,
            );

            let offset: number | undefined;
            ingestion = createIngestion({
                db,
                doneRetentionMs: 24 * 60 * 60 * 1000,
                pruneIntervalMs: 60_000,
                api: {
                    async getUpdates(options, signal) {
                        offset = options?.offset;
                        await new Promise<void>((resolve) =>
                            signal?.addEventListener('abort', () => resolve(), { once: true }),
                        );
                        return [];
                    },
                },
                async processUpdate() {
                    await Bun.sleep(50);
                },
            });

            await ingestion.start();
            await until(async () => {
                const rows = await sql.unsafe(
                    `SELECT id, status FROM ${schema}.updates ORDER BY id`,
                );
                return rows.length === 2 && rows.every((row) => row.status === 'done');
            });

            const remaining = await sql.unsafe(
                `SELECT id, status FROM ${schema}.updates ORDER BY id`,
            );
            expect(remaining.map((row) => [Number(row.id), row.status])).toEqual([
                [3, 'done'],
                [4, 'done'],
            ]);
            expect(offset).toBe(5);
        } finally {
            await ingestion?.stop();
            await close();
            await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
            await sql.end();
        }
    },
);

test.skipIf(!databaseUrl)(
    'dead-letters poison-pill updates after maxAttempts without wedging the chat lane',
    async () => {
        if (!databaseUrl) throw new Error('TELEGRAM_TEST_DATABASE_URL is required');
        const sql = postgres(databaseUrl, { max: 1 });
        const schema = `telegram_poison_${crypto.randomUUID().replaceAll('-', '')}`;
        await sql.unsafe(`CREATE SCHEMA ${schema}`);
        const url = new URL(databaseUrl);
        url.searchParams.set('options', `-c search_path=${schema}`);
        const { db, close } = createDb(url.toString());
        const processed: number[] = [];
        let ingestion: ReturnType<typeof createIngestion> | undefined;
        try {
            await sql.unsafe(
                `CREATE TABLE ${schema}.updates (id bigint PRIMARY KEY, payload jsonb NOT NULL, received_at timestamptz DEFAULT now(), status text DEFAULT 'pending')`,
            );
            let sentBatch = false;
            ingestion = createIngestion({
                db,
                maxAttempts: 3,
                initialRetryDelayMs: 5,
                onError() {},
                api: {
                    async getUpdates(_options, signal) {
                        if (!sentBatch) {
                            sentBatch = true;
                            return [message(1, 10), message(2, 10)];
                        }
                        await new Promise<void>((resolve) =>
                            signal?.addEventListener('abort', () => resolve(), { once: true }),
                        );
                        return [];
                    },
                },
                async processUpdate(update) {
                    processed.push(update.update_id);
                    if (update.update_id === 1) throw new Error('poison payload');
                },
            });

            expect(ingestion.isHealthy()).toBe(false);
            await ingestion.start();
            expect(ingestion.isHealthy()).toBe(true);
            await until(() => processed.includes(2));
            await until(async () => {
                const rows = await sql.unsafe(
                    `SELECT id, status FROM ${schema}.updates ORDER BY id`,
                );
                return rows[1]?.status === 'done';
            });
            const rows = await sql.unsafe(`SELECT id, status FROM ${schema}.updates ORDER BY id`);
            expect(rows.map((row) => [Number(row.id), row.status])).toEqual([
                [1, 'failed'],
                [2, 'done'],
            ]);
            expect(processed.filter((id) => id === 1)).toHaveLength(3);
            await ingestion.stop();
            expect(ingestion.isHealthy()).toBe(false);
        } finally {
            await ingestion?.stop();
            await close();
            await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
            await sql.end();
        }
    },
);

test.skipIf(!databaseUrl)(
    'isolates business message lanes from direct chats and coalesces same-sender bursts',
    async () => {
        if (!databaseUrl) throw new Error('TELEGRAM_TEST_DATABASE_URL is required');
        const sql = postgres(databaseUrl, { max: 1 });
        const schema = `telegram_business_${crypto.randomUUID().replaceAll('-', '')}`;
        await sql.unsafe(`CREATE SCHEMA ${schema}`);
        const url = new URL(databaseUrl);
        url.searchParams.set('options', `-c search_path=${schema}`);
        const { db, close } = createDb(url.toString());
        const gate = deferred();
        const seen: { id: number; deferReply: boolean }[] = [];
        let ingestion: ReturnType<typeof createIngestion> | undefined;

        try {
            await sql.unsafe(
                `CREATE TABLE ${schema}.updates (id bigint PRIMARY KEY, payload jsonb NOT NULL, received_at timestamptz DEFAULT now(), status text DEFAULT 'pending')`,
            );

            const peer = { id: 10, is_bot: false, first_name: 'Alice' } as const;
            const owner = { id: 200, is_bot: false, first_name: 'Bob' } as const;
            const peerChat = { id: 10, type: 'private', first_name: 'Alice' } as const;
            const batch: Update[] = [
                message(1, 10),
                {
                    update_id: 2,
                    business_message: {
                        message_id: 2,
                        date: 0,
                        business_connection_id: 'bc_1',
                        from: peer,
                        chat: peerChat,
                        text: 'part 1',
                    },
                },
                {
                    update_id: 3,
                    business_message: {
                        message_id: 3,
                        date: 0,
                        business_connection_id: 'bc_1',
                        from: peer,
                        chat: peerChat,
                        text: 'part 2',
                    },
                },
                {
                    update_id: 4,
                    business_message: {
                        message_id: 4,
                        date: 0,
                        business_connection_id: 'bc_1',
                        from: owner,
                        chat: peerChat,
                        text: 'owner note',
                    },
                },
            ];

            let polled = false;
            ingestion = createIngestion({
                db,
                api: {
                    async getUpdates(_options, signal) {
                        if (!polled) {
                            polled = true;
                            return batch;
                        }
                        await new Promise<void>((resolve) =>
                            signal?.addEventListener('abort', () => resolve(), { once: true }),
                        );
                        return [];
                    },
                },
                async processUpdate(update, context) {
                    if (update.update_id === 1) await gate.promise;
                    seen.push({ id: update.update_id, deferReply: context.deferReply });
                },
            });

            await ingestion.start();
            await until(() => seen.some((entry) => entry.id === 4));
            // Business lane ran while regular DM chat 10 was still blocked on gate.
            expect(seen).toEqual([
                { id: 2, deferReply: true },
                { id: 3, deferReply: false },
                { id: 4, deferReply: false },
            ]);

            gate.resolve();
            await until(() => seen.some((entry) => entry.id === 1));
            await ingestion.stop();
        } finally {
            gate.resolve();
            await ingestion?.stop();
            await close();
            await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
            await sql.end();
        }
    },
);

test.skipIf(!databaseUrl)(
    'debounces across polls and isolates forum topics and private trace',
    async () => {
        if (!databaseUrl) throw new Error('TELEGRAM_TEST_DATABASE_URL is required');
        const sql = postgres(databaseUrl, { max: 1 });

        const schema = `telegram_lanes_${crypto.randomUUID().replaceAll('-', '')}`;
        await sql.unsafe(`CREATE SCHEMA ${schema}`);
        const url = new URL(databaseUrl);
        url.searchParams.set('options', `-c search_path=${schema}`);
        const { db, close } = createDb(url.toString());
        const gate = deferred();
        const seen: { id: number; defer: boolean }[] = [];
        let ingestion: ReturnType<typeof createIngestion> | undefined;
        try {
            await sql.unsafe(
                `CREATE TABLE ${schema}.updates (id bigint PRIMARY KEY, payload jsonb NOT NULL, received_at timestamptz DEFAULT now(), status text DEFAULT 'pending')`,
            );

            const forum = { id: -100, type: 'supergroup', title: 'Forum', is_forum: true } as const;
            function topic(id: number, thread: number): Update {
                return {
                    update_id: id,
                    message: {
                        message_id: id,
                        date: 0,
                        chat: forum,
                        from: { id: 99, is_bot: false, first_name: 'Test' },
                        message_thread_id: thread,
                        is_topic_message: true,
                        text: 'hello',
                    },
                };
            }
            const trace = message(5, 10);
            if (trace.message) trace.message.text = '/trace@mybot';
            let poll = 0;
            ingestion = createIngestion({
                db,
                botUsername: 'mybot',
                api: {
                    async getUpdates(_options, signal) {
                        poll++;
                        if (poll === 1) return [message(1, 10), topic(3, 11), topic(4, 12)];
                        if (poll === 2) {
                            await Bun.sleep(100);
                            return [message(2, 10), trace];
                        }
                        await new Promise<void>((resolve) =>
                            signal?.addEventListener('abort', () => resolve(), { once: true }),
                        );
                        return [];
                    },
                },
                async processUpdate(update, context) {
                    seen.push({ id: update.update_id, defer: context.deferReply });
                    if (update.update_id === 3) await gate.promise;
                },
            });

            await ingestion.start();
            await until(() => [2, 4, 5].every((id) => seen.some((entry) => entry.id === id)));
            expect(seen.find((entry) => entry.id === 1)?.defer).toBe(true);
            expect(seen.find((entry) => entry.id === 2)?.defer).toBe(false);
            expect(seen.findIndex((entry) => entry.id === 5)).toBeLessThan(
                seen.findIndex((entry) => entry.id === 1),
            );
        } finally {
            gate.resolve();
            await ingestion?.stop();
            await close();
            await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
            await sql.end();
        }
    },
);
