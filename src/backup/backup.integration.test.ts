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

            await expect(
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
            await expect(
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

            const scheduledDir = join(dir, 'scheduled');
            await mkdir(scheduledDir);
            const dayMs = 86_400_000;
            const today = Math.floor(Date.now() / dayMs) * dayMs;
            const seeded: { name: string; date: Date; age: number }[] = [];
            for (let age = 1; age <= 220; age++) {
                for (const hour of [12, 8]) {
                    const date = new Date(today - age * dayMs + hour * 3_600_000);
                    const stamp = date.toISOString().replaceAll(':', '-');
                    const name = `backup-${stamp}-${crypto.randomUUID()}`;
                    seeded.push({ name, date, age });
                    await mkdir(join(scheduledDir, name));
                }
            }
            await mkdir(join(scheduledDir, 'unrelated'));
            await mkdir(join(scheduledDir, 'backup-not-a-timestamp'));

            const stopBroken = scheduleBackups({
                databaseUrl: brokenUrl.toString(),
                backupDir: scheduledDir,
            });
            await stopBroken();
            expect((await readdir(scheduledDir)).length).toBe(seeded.length + 2);

            const stop = scheduleBackups(
                { databaseUrl: sourceUrl.toString(), backupDir: scheduledDir },
                50,
            );
            try {
                const deadline = Date.now() + 10_000;
                while (
                    !(await readdir(scheduledDir)).some((name) =>
                        name.startsWith(`backup-${new Date(today).toISOString().slice(0, 10)}T`),
                    )
                ) {
                    if (Date.now() > deadline)
                        throw new Error('Timed out waiting for scheduled backup');
                    await Bun.sleep(20);
                }
            } finally {
                await stop();
            }
            const remaining = (await readdir(scheduledDir)).sort();
            const actualDump = remaining.find((name) =>
                name.startsWith(`backup-${new Date(today).toISOString().slice(0, 10)}T`),
            );
            expect(actualDump).toBeDefined();
            expect(await Bun.file(join(scheduledDir, actualDump!, 'postgres.dump')).exists()).toBe(
                true,
            );

            const slots = new Set<string>();
            const expected = seeded
                .filter(({ date, age }) => {
                    if (age > 218) return false;
                    const monday = new Date(date);
                    const weekday = (date.getUTCDay() + 6) % 7;
                    monday.setUTCDate(date.getUTCDate() - weekday);
                    const week = monday.toISOString().slice(0, 10);
                    const slot =
                        age <= 6
                            ? `day:${age}`
                            : age <= 36
                              ? `half:${week}:${weekday < 4 ? 'early' : 'late'}`
                              : `week:${week}`;
                    if (slots.has(slot)) return false;
                    slots.add(slot);
                    return true;
                })
                .map(({ name }) => name);
            expect(remaining).toEqual(
                [...expected, actualDump!, 'unrelated', 'backup-not-a-timestamp'].sort(),
            );

            const stopRestart = scheduleBackups(
                { databaseUrl: sourceUrl.toString(), backupDir: scheduledDir },
                50,
            );
            await Bun.sleep(150);
            await stopRestart();
            expect((await readdir(scheduledDir)).sort()).toEqual(remaining);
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
