import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { createDb, type Db } from '../db/client';
import { chats, workspaces } from '../db/schema';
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
): Promise<{ path: string; type: string; content?: string }[]> {
    const [row] = await db
        .select({ snapshot: workspaces.snapshot })
        .from(workspaces)
        .where(eq(workspaces.chatId, chatId));
    if (!row) throw new Error('Workspace snapshot is missing');
    return JSON.parse(gunzipSync(row.snapshot).toString('utf8'));
}

test.skipIf(!databaseUrl)(
    'a rejected workspace write leaves the previous agent instructions in effect',
    async () => {
        await withSchema(async (db) => {
            const sandbox = createSandbox({ db });
            const scope = { chatId: 1 };
            try {
                await sandbox.execute({ ...scope, command: 'echo saved > ~/agent.md' });
                // Reject new writes without invalidating the existing snapshot.
                await db.execute(
                    'ALTER TABLE workspaces ADD CONSTRAINT reject_write CHECK (false) NOT VALID',
                );
                await expect(
                    sandbox.execute({ ...scope, command: 'echo unsaved > ~/agent.md' }),
                ).rejects.toThrow();
                expect(await sandbox.readAgentFile(scope)).toBe('saved');
            } finally {
                await sandbox.close();
            }
        });
    },
);

test.skipIf(!databaseUrl)(
    'file exchange is scoped, preserves bytes and refuses links or overwrites',
    async () => {
        await withSchema(async (db) => {
            const sandbox = createSandbox({ db });
            const key = { chatId: 1 };
            try {
                const bytes = Buffer.from([255, 0, 254]);
                await sandbox.addFile(key, 'photo.jpg', bytes);
                await expect(
                    sandbox.addFile(key, 'photo.jpg', Buffer.from('overwritten')),
                ).rejects.toThrow('already exists');
                await expect(sandbox.addFile(key, '../agent.md', bytes)).rejects.toThrow(
                    'filename',
                );
                await expect(sandbox.readFile({ chatId: 2 }, 'photo.jpg')).rejects.toThrow(
                    'regular file',
                );
                await sandbox.execute({
                    ...key,
                    command: 'echo test > ~/agent.md; ln -s ~/agent.md /files/link.txt',
                });
                expect(await sandbox.readFile(key, 'photo.jpg')).toEqual(bytes);
                await expect(sandbox.readFile(key, 'link.txt')).rejects.toThrow('regular file');
                await sandbox.execute({
                    ...key,
                    command: 'rm -rf /files; ln -s /home/user /files',
                });
                await expect(sandbox.addFile(key, 'other.txt', bytes)).rejects.toThrow('directory');
            } finally {
                await sandbox.close();
            }
        });
    },
);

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

test.skipIf(!databaseUrl)(
    'generated members report is lazy, read-only, scoped and not persisted',
    async () => {
        await withSchema(async (db) => {
            await db.insert(chats).values([
                { id: 11, type: 'group', info: {} },
                { id: 12, type: 'supergroup', info: {} },
                { id: 13, type: 'private', info: {} },
            ]);

            const calls: number[] = [];
            const sandbox = createSandbox({
                db,
                readMembersReport: async (id) => {
                    calls.push(id);
                    return `members ${id} call ${calls.length}\n`;
                },
            });
            function execute(chatId: number, command: string) {
                return sandbox.execute({ chatId, command });
            }

            try {
                expect((await execute(11, 'ls /group; echo saved > /saved')).stdout).toContain(
                    'members-generated.md',
                );
                expect(calls).toEqual([]);
                expect(
                    (
                        await execute(
                            11,
                            'cat /group/members-generated.md /group/members-generated.md',
                        )
                    ).stdout,
                ).toBe('members 11 call 1\nmembers 11 call 1\n');
                expect(calls).toEqual([11]);

                for (const command of [
                    'echo x > /group/members-generated.md',
                    'echo x >> /group/members-generated.md',
                    'rm /group/members-generated.md',
                    'mv /group/members-generated.md /group/other',
                    'mv /group/members-generated.md /moved',
                    'chmod 777 /group/members-generated.md',
                    'echo x > /group/new',
                    'rm -r /group',
                ])
                    expect((await execute(11, command)).exitCode).not.toBe(0);
                expect((await execute(11, 'cat /group/members-generated.md')).stdout).toMatch(
                    /^members 11 call \d+\n$/,
                );
                expect((await execute(11, 'test -e /moved')).exitCode).not.toBe(0);
                const entries = await readStoredEntries(db, 11);
                expect(
                    entries.some(
                        (entry) => entry.path.startsWith('/group') || entry.path === '/moved',
                    ),
                ).toBe(false);

                expect((await execute(12, 'cat /group/members-generated.md')).stdout).toContain(
                    'members 12',
                );
                expect((await execute(13, 'test -e /group')).exitCode).not.toBe(0);
                expect((await execute(14, 'test -e /group')).exitCode).not.toBe(0);

                const unconfigured = createSandbox({ db });
                try {
                    expect(
                        (await unconfigured.execute({ chatId: 11, command: 'test -e /group' }))
                            .exitCode,
                    ).not.toBe(0);
                    expect(
                        (await unconfigured.execute({ chatId: 11, command: 'cat /saved' })).stdout,
                    ).toBe('saved\n');
                } finally {
                    await unconfigured.close();
                }
            } finally {
                await sandbox.close();
            }
        });
    },
);
