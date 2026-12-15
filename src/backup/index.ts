import { lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

interface BackupOptions {
    databaseUrl: string;
    backupDir: string;
}

interface RestoreOptions {
    databaseUrl: string;
    backupSet: string;
    replace: boolean;
}

const connectionParameters = new Map(
    Object.entries({
        host: 'PGHOST',
        hostaddr: 'PGHOSTADDR',
        port: 'PGPORT',
        dbname: 'PGDATABASE',
        user: 'PGUSER',
        password: 'PGPASSWORD',
        sslmode: 'PGSSLMODE',
        sslcert: 'PGSSLCERT',
        sslkey: 'PGSSLKEY',
        sslrootcert: 'PGSSLROOTCERT',
        sslcrl: 'PGSSLCRL',
        sslcrldir: 'PGSSLCRLDIR',
        sslpassword: 'PGSSLPASSWORD',
        connect_timeout: 'PGCONNECT_TIMEOUT',
        application_name: 'PGAPPNAME',
        options: 'PGOPTIONS',
        service: 'PGSERVICE',
        target_session_attrs: 'PGTARGETSESSIONATTRS',
        gssencmode: 'PGGSSENCMODE',
        channel_binding: 'PGCHANNELBINDING',
    }),
);

function connectionEnvironment(databaseUrl: string): NodeJS.ProcessEnv {
    let url: URL;
    try {
        url = new URL(databaseUrl);
    } catch {
        throw new Error('Invalid PostgreSQL URL');
    }
    if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:')
        throw new Error('Expected a PostgreSQL URL');
    const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith('PG')),
    );
    if (url.hostname) {
        const host = decodeURIComponent(url.hostname);
        env.PGHOST = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    }
    if (url.port) env.PGPORT = url.port;
    if (url.pathname.length > 1) env.PGDATABASE = decodeURIComponent(url.pathname.slice(1));
    if (url.username) env.PGUSER = decodeURIComponent(url.username);
    if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
    for (const [key, value] of url.searchParams) {
        const name = connectionParameters.get(key);
        if (!name) throw new Error(`Unsupported PostgreSQL URL parameter: ${key}`);
        env[name] = value;
    }
    return env;
}

const defaultProcessTimeoutMs = 120_000;
const staleTempAgeMs = 60 * 60 * 1000;

async function runPostgres(
    command: string,
    args: string[],
    databaseUrl: string,
    timeoutMs = defaultProcessTimeoutMs,
) {
    const process = Bun.spawn([command, ...args], {
        env: connectionEnvironment(databaseUrl),
        stdout: 'ignore',
        stderr: 'ignore',
        signal: AbortSignal.timeout(timeoutMs),
    });
    if ((await process.exited) !== 0)
        throw new Error(`${command} failed; check the connection and database permissions`);
}

async function entries(path: string) {
    try {
        return await readdir(path, { withFileTypes: true });
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
        throw error;
    }
}

export async function createBackup({ databaseUrl, backupDir }: BackupOptions): Promise<string> {
    await mkdir(backupDir, { recursive: true });
    const temporary = await mkdtemp(join(resolve(backupDir), '.backup-'));
    const completed = join(
        resolve(backupDir),
        `backup-${new Date().toISOString().replaceAll(':', '-')}-${crypto.randomUUID()}`,
    );
    try {
        await runPostgres(
            'pg_dump',
            ['--no-password', '--format=custom', '--file', join(temporary, 'postgres.dump')],
            databaseUrl,
        );
        await rename(temporary, completed);
        return completed;
    } finally {
        await rm(temporary, { recursive: true, force: true });
    }
}

const dayMs = 24 * 60 * 60 * 1000;

function backupTimestamp(name: string): number | undefined {
    const match = /^backup-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z)-[0-9a-f-]{36}$/.exec(name);
    if (!match) return undefined;
    const iso = `${match[1].slice(0, 13)}:${match[1].slice(14, 16)}:${match[1].slice(17)}`;
    const timestamp = Date.parse(iso);
    return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === iso
        ? timestamp
        : undefined;
}

async function scheduledBackup(options: BackupOptions) {
    const existing = await entries(options.backupDir);
    const today = Math.floor(Date.now() / dayMs);
    if (
        existing.some((entry) => {
            const timestamp = entry.isDirectory() ? backupTimestamp(entry.name) : undefined;
            return timestamp !== undefined && Math.floor(timestamp / dayMs) === today;
        })
    )
        return;

    await createBackup(options);
    const dirEntries = await entries(options.backupDir);
    const backups = dirEntries
        .filter((entry) => entry.isDirectory() && backupTimestamp(entry.name) !== undefined)
        .map((entry) => entry.name)
        .sort()
        .reverse();
    const covered = new Set<string>();
    const currentDay = Math.floor(Date.now() / dayMs);
    for (const name of backups) {
        const timestamp = backupTimestamp(name)!;
        const day = Math.floor(timestamp / dayMs);
        const age = currentDay - day;
        // Unix day 0 was Thursday; align weeks to Monday.
        const week = Math.floor((day + 3) / 7);
        const weekday = day + 3 - week * 7;
        const slot =
            age <= 6
                ? `day:${day}`
                : age <= 36
                  ? `half:${week}:${weekday < 4 ? 0 : 1}`
                  : `week:${week}`;
        if (age <= 218 && !covered.has(slot)) covered.add(slot);
        else await rm(join(options.backupDir, name), { recursive: true, force: true });
    }

    const nowMs = Date.now();
    for (const entry of dirEntries) {
        if (!entry.isDirectory() || !entry.name.startsWith('.backup-')) continue;
        const path = join(options.backupDir, entry.name);
        const info = await lstat(path).catch(() => undefined);
        if (info && nowMs - info.mtimeMs >= staleTempAgeMs)
            await rm(path, { recursive: true, force: true });
    }
}

export function scheduleBackups(options: BackupOptions, intervalMs = 60_000) {
    let running: Promise<void> | undefined;
    function check() {
        if (running) return;
        running = scheduledBackup(options)
            .catch((error) => console.error('Backup failed:', error))
            .finally(() => {
                running = undefined;
            });
    }
    check();
    const timer = setInterval(check, intervalMs);
    return async () => {
        clearInterval(timer);
        await running;
    };
}

export async function restoreBackup({
    databaseUrl,
    backupSet,
    replace,
}: RestoreOptions): Promise<void> {
    if (!replace)
        throw new Error('Restore requires explicit replacement consent and a stopped application');
    const dumpPath = join(backupSet, 'postgres.dump');
    const info = await lstat(dumpPath);
    if (!info.isFile()) throw new Error('Invalid backup set: postgres.dump');

    await runPostgres(
        'pg_restore',
        [
            '--no-password',
            '--clean',
            '--if-exists',
            '--no-owner',
            '--no-privileges',
            '--exit-on-error',
            '--single-transaction',
            '--dbname',
            '',
            dumpPath,
        ],
        databaseUrl,
    );
}
