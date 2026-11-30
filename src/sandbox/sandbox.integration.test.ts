import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { createDb, type Db } from '../db/client';
import { workspaces } from '../db/schema';
import { createSandbox } from './index';

const databaseUrl = process.env.TEST_DATABASE_URL;

async function withSchema(run: (db: Db) => Promise<void>) {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');
    const schema = `sandbox_test_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    const url = new URL(databaseUrl);
    url.searchParams.set('options', `-c search_path=${schema}`);
    const { db, close } = createDb(url.toString());
    try {
        await migrate(db, {
            migrationsFolder: join(import.meta.dir, '../db/migrations'),
            migrationsSchema: schema,
        });
        await run(db);
    } finally {
        await close();
        await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
        await admin.end();
    }
}

async function readStoredEntries(
    db: Db,
    chatId: number,
): Promise<{ type: string; content?: string }[]> {
    const [row] = await db
        .select({ snapshot: workspaces.snapshot })
        .from(workspaces)
        .where(eq(workspaces.chatId, chatId));
    if (!row) throw new Error('Workspace snapshot is missing');
    return JSON.parse(gunzipSync(row.snapshot).toString('utf8'));
}

test.skipIf(!databaseUrl)(
    'execution, persistence, isolation, JavaScript and network policy',
    async () => {
        await withSchema(async (db) => {
            const sandbox = createSandbox({ db });

            let requests = 0;
            const server = Bun.serve({
                hostname: '127.0.0.1',
                port: 0,
                fetch() {
                    requests++;
                    return new Response('reachable');
                },
            });
            function execute(command: string, javascriptEnabled = false) {
                return sandbox.execute({ chatId: 1, command, javascriptEnabled });
            }

            try {
                await sandbox.recover();
                expect(
                    await execute(
                        "printf 'one\\ntwo\\n' > file; cat file | grep two; echo error >&2; exit 7",
                    ),
                ).toEqual({ stdout: 'two\n', stderr: 'error\n', exitCode: 7 });
                expect((await execute('cat file')).stdout).toBe('one\ntwo\n');
                expect(
                    (await sandbox.execute({ chatId: 2, command: 'cat file' })).exitCode,
                ).not.toBe(0);
                expect((await execute('js-exec -c "console.log(1)"')).exitCode).not.toBe(0);
                expect((await execute('js-exec -c "console.log(1 + 2)"', true)).stdout).toBe('3\n');

                const url = `http://127.0.0.1:${server.port}/`;
                expect((await execute(`curl ${url}`)).exitCode).not.toBe(0);
                const network = await execute(`js-exec -c 'await fetch("${url}")'`, true);
                expect(network.exitCode).not.toBe(0);
                expect(network.stderr).toContain('Network access not configured');
                expect(requests).toBe(0);

                expect(
                    (
                        await execute(
                            `js-exec -c 'require("fs").writeFileSync("binary", Buffer.from([0, 255, 65]))'; mkdir dir; ln binary hard; ln -s ../binary dir/link`,
                            true,
                        )
                    ).exitCode,
                ).toBe(0);
                await sandbox.close();
                const restarted = createSandbox({ db });
                try {
                    expect(
                        (
                            await restarted.execute({
                                chatId: 1,
                                command: 'cat dir/link | base64',
                            })
                        ).stdout.trim(),
                    ).toBe('AP9B');
                    expect(
                        (
                            await restarted.execute({ chatId: 1, command: 'cat hard | base64' })
                        ).stdout.trim(),
                    ).toBe('AP9B');
                    await restarted.resetFiles({ chatId: 1 });
                    expect(
                        (await restarted.execute({ chatId: 1, command: 'cat file' })).exitCode,
                    ).not.toBe(0);
                } finally {
                    await restarted.close();
                }
            } finally {
                await server.stop();
                await sandbox.close();
            }
        });
    },
);

test.skipIf(!databaseUrl)(
    'quota covers JavaScript and append, and deletion frees space',
    async () => {
        await withSchema(async (db) => {
            const sandbox = createSandbox({ db });
            function execute(command: string) {
                return sandbox.execute({ chatId: 1, command, javascriptEnabled: true });
            }

            try {
                const append = `js-exec -c 'require("fs").appendFileSync("big", "x".repeat(4000000))'`;
                for (let i = 0; i < 6; i++) expect((await execute(append)).exitCode).toBe(0);
                expect((await execute('stat -c %s big')).stdout.trim()).toBe('24000000');
                const overflow = await execute(append);
                expect(overflow.exitCode).not.toBe(0);
                expect(overflow.stderr).toContain('ENOSPC');
                expect((await execute('ln -s big alias')).exitCode).toBe(0);
                const symlinkOverflow = await execute(
                    `js-exec -c 'require("fs").appendFileSync("alias", "x".repeat(4000000))'`,
                );
                expect(symlinkOverflow.exitCode).not.toBe(0);
                expect(symlinkOverflow.stderr).toContain('ENOSPC');

                const entries = await readStoredEntries(db, 1);
                const used = entries.reduce(
                    (size, entry) =>
                        size +
                        (entry.type === 'file' ? Buffer.from(entry.content!, 'base64').length : 0),
                    0,
                );
                const remaining = 25_000_000 - used;
                expect(remaining).toBeGreaterThan(0);
                const fill = await execute(
                    `js-exec -c 'require("fs").appendFileSync("big", "x".repeat(${remaining}))'`,
                );
                expect(fill.exitCode).toBe(0);
                expect((await execute('echo x >> alias')).exitCode).not.toBe(0);
                const full = await readStoredEntries(db, 1);
                expect(
                    full.reduce(
                        (size, entry) =>
                            size +
                            (entry.type === 'file'
                                ? Buffer.from(entry.content!, 'base64').length
                                : 0),
                        0,
                    ),
                ).toBe(25_000_000);
                expect(
                    (await sandbox.execute({ chatId: 1, command: 'test -e big' })).exitCode,
                ).toBe(0);
                await sandbox.close();
                const restarted = createSandbox({ db });
                try {
                    expect(
                        (
                            await restarted.execute({
                                chatId: 1,
                                command: 'rm big; echo recovered > ok; cat ok',
                            })
                        ).stdout,
                    ).toBe('recovered\n');
                } finally {
                    await restarted.close();
                }
            } finally {
                await sandbox.close();
            }
        });
    },
    120_000,
);

test.skipIf(!databaseUrl)(
    'concurrent operations on the same workspace are serialized',
    async () => {
        await withSchema(async (db) => {
            const first = createSandbox({ db });
            const second = createSandbox({ db });
            try {
                await Promise.all([
                    first.execute({ chatId: 1, command: 'sleep 0.1; echo first >> order' }),
                    second.execute({ chatId: 1, command: 'echo second >> order' }),
                ]);
                expect((await first.execute({ chatId: 1, command: 'cat order' })).stdout).toBe(
                    'first\nsecond\n',
                );
            } finally {
                await first.close();
                await second.close();
            }
        });
    },
);
