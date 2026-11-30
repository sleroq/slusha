import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider } from '@earendil-works/pi-ai';
import postgres from 'postgres';
import { createAgentSessions, PostgresStorage, type AgentActions } from '../agent';
import { createDb } from '../db/client';
import { migrateDb } from '../db/migrate';
import { events } from '../db/schema';
import { createSandbox } from '../sandbox';
import { createBackup, restoreBackup, scheduleBackups } from './index';

const databaseUrl = process.env.TEST_DATABASE_URL;
const available = databaseUrl && Bun.which('pg_dump') && Bun.which('pg_restore');

test.skipIf(!available)(
    'backs up PostgreSQL (events, durable sessions, workspaces) and restores a selected set',
    async () => {
        if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');

        const dir = await mkdtemp(join(tmpdir(), 'backup-test-'));
        const sourceName = `backup_source_${crypto.randomUUID().replaceAll('-', '')}`;
        const targetName = `backup_target_${crypto.randomUUID().replaceAll('-', '')}`;
        const admin = postgres(databaseUrl, { max: 1 });
        const sourceUrl = new URL(databaseUrl);
        sourceUrl.pathname = `/${sourceName}`;
        const targetUrl = new URL(databaseUrl);
        targetUrl.pathname = `/${targetName}`;
        let source: ReturnType<typeof createDb> | undefined;
        let target: ReturnType<typeof createDb> | undefined;
        let sourceSessions: Awaited<ReturnType<typeof createAgentSessions>> | undefined;
        let targetSessions: Awaited<ReturnType<typeof createAgentSessions>> | undefined;
        try {
            await admin.unsafe(`CREATE DATABASE "${sourceName}"`);
            await admin.unsafe(`CREATE DATABASE "${targetName}"`);
            source = createDb(sourceUrl.toString());
            target = createDb(targetUrl.toString());
            await migrateDb(source.db);
            await migrateDb(target.db);

            await source.db.insert(events).values({
                updateId: 1,
                chatId: 1,
                topicId: 2,
                messageId: 1,
                userId: 1,
                kind: 'message',
                payload: { text: 'before' },
                occurredAt: new Date(),
            });
            const faux = fauxProvider({ provider: 'opencode-go', models: [{ id: 'test' }] });
            const models = createModels();
            models.setProvider(faux.provider);
            const actions: AgentActions = {
                async reply() {},
                async react() {},
                async shell() {
                    return '';
                },
            };
            sourceSessions = await createAgentSessions({
                storage: await PostgresStorage.open(source.sql),
                models,
                actions,
            });
            await sourceSessions.append(
                { chatId: 1, topicId: 2 },
                { id: 10, generation: 0, text: 'before session' },
            );
            const sandbox = createSandbox({ db: source.db });
            expect(await sandbox.execute({ chatId: 1, command: 'echo original > /file' })).toEqual({
                stdout: '',
                stderr: '',
                exitCode: 0,
            });

            const backupDir = join(dir, 'backups');
            const backupSet = await createBackup({
                databaseUrl: sourceUrl.toString(),
                backupDir,
            });

            await source.db.insert(events).values({
                updateId: 2,
                chatId: 1,
                topicId: 2,
                messageId: 2,
                userId: 1,
                kind: 'message',
                payload: { text: 'after' },
                occurredAt: new Date(),
            });
            await sourceSessions.append(
                { chatId: 1, topicId: 2 },
                { id: 11, generation: 0, text: 'after session' },
            );
            expect(await sandbox.execute({ chatId: 1, command: 'echo changed > /file' })).toEqual({
                stdout: '',
                stderr: '',
                exitCode: 0,
            });
            await sandbox.close();
            await sourceSessions.close();
            sourceSessions = undefined;

            expect(
                restoreBackup({
                    databaseUrl: targetUrl.toString(),
                    backupSet,
                    replace: false,
                }),
            ).rejects.toThrow('explicit replacement');
            await target.db.insert(events).values({
                updateId: 99,
                chatId: 1,
                topicId: 2,
                messageId: 99,
                userId: 1,
                kind: 'message',
                payload: { text: 'old target' },
                occurredAt: new Date(),
            });
            await restoreBackup({
                databaseUrl: targetUrl.toString(),
                backupSet,
                replace: true,
            });

            const restoredEvents = await target.db.select().from(events);
            expect(restoredEvents.map((row) => row.updateId)).toEqual([1]);
            targetSessions = await createAgentSessions({
                storage: await PostgresStorage.open(target.sql),
                models,
                actions,
            });
            expect(targetSessions.discovered).toEqual([{ chatId: 1, topicId: 2 }]);
            expect(await targetSessions.checkpoint({ chatId: 1, topicId: 2 })).toEqual({
                generation: 0,
                eventId: 10,
            });
            await targetSessions.close();
            targetSessions = undefined;

            const restoredSandbox = createSandbox({ db: target.db });
            expect(await restoredSandbox.execute({ chatId: 1, command: 'cat /file' })).toEqual({
                stdout: 'original\n',
                stderr: '',
                exitCode: 0,
            });
            await restoredSandbox.close();

            const badSet = join(dir, 'invalid-set');
            await mkdir(badSet);
            expect(
                restoreBackup({
                    databaseUrl: targetUrl.toString(),
                    backupSet: badSet,
                    replace: true,
                }),
            ).rejects.toThrow();

            const brokenUrl = new URL(sourceUrl.toString());
            brokenUrl.pathname = '/nonexistent_backup_db';
            const cli = Bun.spawn(
                ['bun', join(import.meta.dir, 'cli.ts'), 'backup', '--backup-dir', backupDir],
                {
                    env: { ...process.env, DATABASE_URL: brokenUrl.toString() },
                    stdout: 'pipe',
                    stderr: 'pipe',
                },
            );
            const output =
                (await new Response(cli.stdout).text()) + (await new Response(cli.stderr).text());
            expect(await cli.exited).not.toBe(0);
            expect(output).not.toContain(decodeURIComponent(sourceUrl.password));

            const stop = scheduleBackups({ databaseUrl: sourceUrl.toString(), backupDir }, 50, 2);
            const observed = new Set<string>();
            try {
                const deadline = Date.now() + 10_000;
                while (observed.size < 3) {
                    for (const name of await readdir(backupDir))
                        if (name.startsWith('backup-')) observed.add(name);
                    if (Date.now() > deadline)
                        throw new Error('Timed out waiting for scheduled backups');
                    await Bun.sleep(20);
                }
            } finally {
                await stop();
            }
            expect(
                (await readdir(backupDir)).filter((name) => name.startsWith('backup-')).length,
            ).toBeLessThanOrEqual(2);

            for (let i = 0; i < 11; i++) {
                await mkdir(
                    join(
                        backupDir,
                        `backup-2000-01-01T00-00-${String(i).padStart(2, '0')}.000Z-${crypto.randomUUID()}`,
                    ),
                );
            }
            const stopDefault = scheduleBackups(
                { databaseUrl: sourceUrl.toString(), backupDir },
                50,
            );
            try {
                const deadline = Date.now() + 10_000;
                while (
                    (await readdir(backupDir)).filter((name) => name.startsWith('backup-')).length >
                    10
                ) {
                    if (Date.now() > deadline)
                        throw new Error('Timed out waiting for default retention');
                    await Bun.sleep(20);
                }
            } finally {
                await stopDefault();
            }
            expect(
                (await readdir(backupDir)).filter((name) => name.startsWith('backup-')).length,
            ).toBe(10);

            for (const name of await readdir(backupDir))
                await rm(join(backupDir, name), { recursive: true, force: true });
            const seeded = [
                'backup-2026-01-05T12-00-00.000Z-00000000-0000-4000-8000-000000000001',
                'backup-2026-01-05T11-59-00.000Z-00000000-0000-4000-8000-000000000002',
                'backup-2026-01-05T11-30-00.000Z-00000000-0000-4000-8000-000000000003',
                'backup-2026-01-05T10-50-00.000Z-00000000-0000-4000-8000-000000000004',
                'backup-2026-01-05T10-10-00.000Z-00000000-0000-4000-8000-000000000005',
                'backup-2026-01-04T09-00-00.000Z-00000000-0000-4000-8000-000000000006',
                'backup-2026-01-04T08-00-00.000Z-00000000-0000-4000-8000-000000000007',
                'backup-2026-01-03T07-00-00.000Z-00000000-0000-4000-8000-000000000008',
                'backup-2026-01-02T06-00-00.000Z-00000000-0000-4000-8000-000000000009',
            ];
            for (const name of seeded) await mkdir(join(backupDir, name));
            const stopTiered = scheduleBackups(
                { databaseUrl: sourceUrl.toString(), backupDir },
                50,
                { recent: 2, hourly: 2, daily: 2 },
            );
            try {
                const deadline = Date.now() + 10_000;
                while (
                    (await readdir(backupDir)).includes(
                        'backup-2026-01-02T06-00-00.000Z-00000000-0000-4000-8000-000000000009',
                    )
                ) {
                    if (Date.now() > deadline)
                        throw new Error('Timed out waiting for tiered retention');
                    await Bun.sleep(20);
                }
            } finally {
                await stopTiered();
            }
            const remaining = (await readdir(backupDir)).sort();
            // Keeps recent + distinct hourly + distinct daily snapshots, pruning intra-bucket duplicates and older days.
            expect(remaining).toHaveLength(6);
            expect(remaining).not.toContain(seeded[2]);
            expect(remaining).not.toContain(seeded[4]);
            expect(remaining).not.toContain(seeded[6]);
            expect(remaining).not.toContain(seeded[8]);
            const days = new Set(remaining.map((name) => name.slice(7, 17)));
            expect(days.size).toBeGreaterThanOrEqual(3);
        } finally {
            await sourceSessions?.close();
            await targetSessions?.close();
            await source?.close();
            await target?.close();
            await admin.unsafe(`DROP DATABASE IF EXISTS "${sourceName}"`);
            await admin.unsafe(`DROP DATABASE IF EXISTS "${targetName}"`);
            await admin.end();
            await rm(dir, { recursive: true, force: true });
        }
    },
    30000,
);
