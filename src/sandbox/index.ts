import { gunzipSync, gzipSync } from 'node:zlib';
import { eq } from 'drizzle-orm';
import { Bash, InMemoryFs } from 'just-bash';
import { z } from 'zod';
import type { Db } from '../db/client';
import { chats, workspaces } from '../db/schema';
import { generatedFiles, GroupMounts } from './generated-files';

export interface SandboxOptions {
    db: Db;
    readMembersReport?: (chatId: number) => Promise<string>;
}

export interface SandboxScope {
    chatId: number;
}

export interface ExecuteOptions extends SandboxScope {
    command: string;
    javascriptEnabled?: boolean;
}

export interface ExecuteResult {
    stdout: string;
    stderr: string;
    exitCode: number;
}

export const agentFilePath = '/home/user/agent.md';
const agentFileLimit = 8_000;
const contentLimit = 25_000_000;
const entryLimit = 10_000;
const entrySchema = z.object({
    path: z.string().startsWith('/'),
    mode: z.number().int(),
    mtime: z.string(),
    type: z.enum(['directory', 'file', 'symlink', 'link']),
    content: z.string().optional(),
});
const snapshotSchema = z.array(entrySchema).max(entryLimit);
type Entry = z.infer<typeof entrySchema>;

// Instances sharing a database handle share a per-chat serialization queue and agent.md cache.
const queuesByDb = new WeakMap<Db, Map<number, Promise<unknown>>>();
const agentFileCacheByDb = new WeakMap<Db, Map<number, string | undefined>>();

function getAgentFileCache(db: Db) {
    let cache = agentFileCacheByDb.get(db);
    if (!cache) {
        cache = new Map();
        agentFileCacheByDb.set(db, cache);
    }
    return cache;
}

function extractAgentFile(entries: readonly Entry[] | undefined): string | undefined {
    const file = entries?.find((entry) => entry.path === agentFilePath);
    if (file?.type !== 'file' || !file.content) return undefined;
    const text = Buffer.from(file.content, 'base64').toString('utf8').trim();
    return text.length > agentFileLimit
        ? `${text.slice(0, agentFileLimit)}\n[agent.md truncated]`
        : text || undefined;
}

async function serialized<T>(db: Db, chatId: number, work: () => Promise<T>): Promise<T> {
    let queues = queuesByDb.get(db);
    if (!queues) {
        queues = new Map();
        queuesByDb.set(db, queues);
    }
    const previous = queues.get(chatId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(work);
    queues.set(chatId, current);
    try {
        return await current;
    } finally {
        if (queues.get(chatId) === current) queues.delete(chatId);
    }
}

async function snapshot(fs: InMemoryFs): Promise<Entry[]> {
    const paths = fs
        .getAllPaths()
        .filter((path) => path !== '/')
        .sort();
    if (paths.length > entryLimit) throw new Error('Sandbox file count limit exceeded');
    const entries: Entry[] = [];
    const identities = new Map<string, string>();
    for (const path of paths) {
        const stat = await fs.lstat(path);
        const common = { path, mode: stat.mode, mtime: stat.mtime.toISOString() };
        if (stat.isDirectory) entries.push({ ...common, type: 'directory' });
        else if (stat.isSymbolicLink)
            entries.push({ ...common, type: 'symlink', content: await fs.readlink(path) });
        else if (stat.isFile) {
            const existing = stat.identity && identities.get(stat.identity);
            if (existing) entries.push({ ...common, type: 'link', content: existing });
            else {
                if (stat.identity) identities.set(stat.identity, path);
                entries.push({
                    ...common,
                    type: 'file',
                    content: Buffer.from(await fs.readFileBuffer(path)).toString('base64'),
                });
            }
        }
    }
    return entries;
}

async function restore(fs: InMemoryFs, entries: Entry[]): Promise<void> {
    for (const name of await fs.readdir('/')) await fs.rm(`/${name}`, { recursive: true });
    const directories: Entry[] = [];
    for (const entry of entries) {
        if (entry.type === 'directory') {
            await fs.mkdir(entry.path);
            directories.push(entry);
        } else if (entry.type === 'symlink') await fs.symlink(entry.content!, entry.path);
        else if (entry.type === 'link') await fs.link(entry.content!, entry.path);
        else await fs.writeFile(entry.path, Buffer.from(entry.content!, 'base64'));
        if (entry.type !== 'symlink' && entry.type !== 'directory') {
            await fs.chmod(entry.path, entry.mode);
            const time = new Date(entry.mtime);
            await fs.utimes(entry.path, time, time);
        }
    }
    // Apply directory modes and timestamps deepest-first after writing children so child
    // writes do not clobber parent mtimes or fail inside read-only directories.
    for (let index = directories.length - 1; index >= 0; index--) {
        const entry = directories[index]!;
        await fs.chmod(entry.path, entry.mode);
        const time = new Date(entry.mtime);
        await fs.utimes(entry.path, time, time);
    }
}

// Only exchange regular files under /files. Do not resolve model-supplied paths or links.
function exchangePath(name: string) {
    if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,99}$/u.test(name))
        throw new Error('Expected a simple filename, not a path');
    return '/files/' + name;
}

function validateChatId(scope: SandboxScope): number {
    if (!Number.isSafeInteger(scope.chatId)) throw new Error('Invalid sandbox scope');
    return scope.chatId;
}

export function createSandbox({ db, readMembersReport }: SandboxOptions) {
    let closed = false;
    const pending = new Set<Promise<unknown>>();
    const agentFileCache = getAgentFileCache(db);

    function run<T>(chatId: number, work: () => Promise<T>): Promise<T> {
        if (closed) return Promise.reject(new Error('Sandbox is closed'));
        const operation = serialized(db, chatId, work);
        pending.add(operation);
        void operation.then(
            () => pending.delete(operation),
            () => pending.delete(operation),
        );
        return operation;
    }

    async function loadSnapshot(chatId: number): Promise<Entry[] | undefined> {
        const [stored] = await db
            .select({ snapshot: workspaces.snapshot })
            .from(workspaces)
            .where(eq(workspaces.chatId, chatId));
        if (!stored) return undefined;
        return snapshotSchema.parse(JSON.parse(gunzipSync(stored.snapshot).toString('utf8')));
    }

    async function save(chatId: number, fs: InMemoryFs, beforeJson?: string) {
        const entries = await snapshot(fs);
        const json = JSON.stringify(entries);
        if (json !== beforeJson) {
            const compressed = gzipSync(Buffer.from(json, 'utf8'));
            await db
                .insert(workspaces)
                .values({ chatId, snapshot: compressed, updatedAt: new Date() })
                .onConflictDoUpdate({
                    target: workspaces.chatId,
                    set: { snapshot: compressed, updatedAt: new Date() },
                });
        }
        agentFileCache.set(chatId, extractAgentFile(entries));
    }

    return {
        async readFile(scope: SandboxScope, filename: string) {
            const chatId = validateChatId(scope);
            const path = exchangePath(filename);
            return run(chatId, async () => {
                const file = (await loadSnapshot(chatId))?.find((entry) => entry.path === path);
                if (file?.type !== 'file' || !file.content)
                    throw new Error('Expected a nonempty regular file in /files');
                return Buffer.from(file.content, 'base64');
            });
        },
        async addFile(scope: SandboxScope, filename: string, bytes: Uint8Array) {
            const chatId = validateChatId(scope);
            const path = exchangePath(filename);
            return run(chatId, async () => {
                const fs = new InMemoryFs({}, { maxTotalBytes: contentLimit });
                const entries = await loadSnapshot(chatId);
                if (entries) await restore(fs, entries);
                else new Bash({ fs, javascript: true });
                const paths = fs.getAllPaths();
                if (paths.includes(path))
                    throw new Error('File already exists; choose a different name');
                if (!paths.includes('/files')) await fs.mkdir('/files');
                if (!(await fs.lstat('/files')).isDirectory)
                    throw new Error('/files must be a directory');
                await fs.writeFile(path, bytes);
                await save(chatId, fs);
                return { path, bytes: bytes.byteLength };
            });
        },
        async readAgentFile(scope: SandboxScope): Promise<string | undefined> {
            const chatId = validateChatId(scope);
            if (closed) throw new Error('Sandbox is closed');
            if (agentFileCache.has(chatId)) return agentFileCache.get(chatId);
            return run(chatId, async () => {
                if (agentFileCache.has(chatId)) return agentFileCache.get(chatId);
                const text = extractAgentFile(await loadSnapshot(chatId));
                agentFileCache.set(chatId, text);
                return text;
            });
        },
        async execute(request: ExecuteOptions): Promise<ExecuteResult> {
            const chatId = validateChatId(request);

            return run(chatId, async () => {
                const fs = new InMemoryFs({}, { maxTotalBytes: contentLimit });
                let mountedFs: GroupMounts | undefined;
                if (readMembersReport) {
                    const [chat] = await db
                        .select({ type: chats.type })
                        .from(chats)
                        .where(eq(chats.id, chatId));
                    if (chat?.type === 'group' || chat?.type === 'supergroup') {
                        mountedFs = new GroupMounts({ base: fs });
                    }
                }

                // Bootstrap both command sets before loading the workspace, so a full
                // workspace can still start a shell and delete files.
                if (!request.javascriptEnabled) new Bash({ fs: mountedFs ?? fs, javascript: true });
                const bash = new Bash({
                    fs: mountedFs ?? fs,
                    javascript: request.javascriptEnabled === true,
                    executionLimits: { maxExecutionTimeMs: 30_000 },
                });

                const entries = await loadSnapshot(chatId);
                let beforeJson: string | undefined;
                if (entries) {
                    await restore(fs, entries);
                    beforeJson = JSON.stringify(entries);
                } else {
                    // Materialize bootstrap files before execution so snapshotting cannot
                    // allocate their contents after a command fills the filesystem.
                    await snapshot(fs);
                }

                if (mountedFs && readMembersReport) {
                    mountedFs.mount(
                        '/group',
                        generatedFiles(() => readMembersReport(chatId)),
                    );
                }

                let result: ExecuteResult;
                try {
                    const { stdout, stderr, exitCode } = await bash.exec(request.command);
                    result = { stdout, stderr, exitCode };
                } catch (error) {
                    if (
                        !(error instanceof Error) ||
                        (!error.message.startsWith('ENOSPC:') &&
                            !error.message.startsWith('EROFS:'))
                    )
                        throw error;
                    result = { stdout: '', stderr: `${error.message}\n`, exitCode: 1 };
                }

                await save(chatId, fs, beforeJson);
                return result;
            });
        },
        async resetFiles(scope: SandboxScope): Promise<void> {
            const chatId = validateChatId(scope);
            await run(chatId, async () => {
                await db.delete(workspaces).where(eq(workspaces.chatId, chatId));
                agentFileCache.set(chatId, undefined);
            });
        },
        async close(): Promise<void> {
            closed = true;
            await Promise.allSettled(pending);
        },
    };
}
