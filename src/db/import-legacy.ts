import { Database } from 'bun:sqlite';
import { z } from 'zod';
import { parseLegacyCharacter } from '../characters';
import { promptKeys } from '../settings';
import { createDb, type Db } from './client';
import { chatMembers, chats, optOuts, settings, summaries, users } from './schema';

type LegacyUser = {
    id: number;
    username: string | null;
    first_name: string;
    info: string;
    last_seen: number | null;
};

type LegacyChat = { id: number; info: string | null };
type LegacyMember = { chat_id: number; user_id: number; last_use: number | null };
type LegacySummary = { chat_id: number; kind: string; content: string };
type LegacyOptOut = { chat_id: number; user_id: number };
type LegacyConfigEntry = { scope_key: string; key: string; value: string };
type LegacyCharacter = { chat_id: number; payload: string; names: string };
const legacyPromptKeys = new Set<string>([...promptKeys, 'profile.about']);
const promptValue = z.string().max(32_000);

function promptScope(scopeKey: string) {
    if (scopeKey === 'global') return { scope: 'global', scopeId: 'global' };
    const match = /^(chat|user):(-?\d+)$/.exec(scopeKey);
    if (!match?.[1] || !match[2]) throw new Error(`Invalid legacy prompt scope: ${scopeKey}`);
    return { scope: match[1], scopeId: match[2] };
}

export async function importLegacy(db: Db, sqlitePath: string) {
    const sqlite = new Database(sqlitePath, { readonly: true });
    try {
        function columns(table: string) {
            return new Set(
                sqlite
                    .query<{ name: string }, [string]>('SELECT name FROM pragma_table_info(?)')
                    .all(table)
                    .map((column) => column.name),
            );
        }
        const userColumns = columns('telegram_users');
        const chatColumns = columns('chats');
        const memberColumns = columns('chat_members');
        const noteColumns = columns('chat_notes');
        const optOutColumns = columns('chat_opt_out_users');
        const configColumns = columns('config_entries');
        const characterColumns = columns('chat_characters');

        return await db.transaction(async (tx) => {
            let userCount = 0;
            let chatCount = 0;
            let memberCount = 0;
            let summaryCount = 0;
            let optOutCount = 0;
            let promptCount = 0;
            let profileCount = 0;
            let characterCount = 0;

            if (['id', 'first_name', 'info'].every((column) => userColumns.has(column))) {
                let username = 'NULL AS username';
                let lastSeen = 'NULL AS last_seen';
                if (userColumns.has('username')) username = 'username';
                if (userColumns.has('last_seen')) lastSeen = 'last_seen';
                const rows = sqlite.query<LegacyUser, []>(
                    `SELECT id, ${username}, first_name, info, ${lastSeen} FROM telegram_users`,
                );
                for (const row of rows.iterate()) {
                    let lastSeenAt = null;
                    if (row.last_seen) lastSeenAt = new Date(row.last_seen);
                    const inserted = await tx
                        .insert(users)
                        .values({
                            id: row.id,
                            username: row.username,
                            firstName: row.first_name,
                            info: JSON.parse(row.info),
                            lastSeen: lastSeenAt,
                        })
                        .onConflictDoNothing()
                        .returning({ id: users.id });
                    userCount += inserted.length;
                }
            }

            const supportedChats = new Set<number>();
            if (chatColumns.has('id') && chatColumns.has('info')) {
                const rows = sqlite.query<LegacyChat, []>('SELECT id, info FROM chats');
                for (const row of rows.iterate()) {
                    let info: unknown;
                    try {
                        info = JSON.parse(row.info ?? 'null');
                    } catch {
                        continue;
                    }
                    if (!info || typeof info !== 'object' || !('type' in info)) continue;
                    const { type } = info;
                    if (type !== 'private' && type !== 'group' && type !== 'supergroup') continue;
                    supportedChats.add(row.id);
                    const inserted = await tx
                        .insert(chats)
                        .values({ id: row.id, type, info })
                        .onConflictDoNothing()
                        .returning({ id: chats.id });
                    chatCount += inserted.length;
                }
            }

            if (['chat_id', 'user_id', 'last_use'].every((column) => memberColumns.has(column))) {
                const storedChats = await tx.select({ id: chats.id, type: chats.type }).from(chats);
                for (const chat of storedChats) {
                    if (
                        chat.type !== 'private' &&
                        chat.type !== 'group' &&
                        chat.type !== 'supergroup'
                    ) {
                        supportedChats.delete(chat.id);
                    }
                }
                const knownUsers = new Set(
                    (await tx.select({ id: users.id }).from(users)).map((user) => user.id),
                );
                const rows = sqlite.query<LegacyMember, []>(
                    'SELECT chat_id, user_id, last_use FROM chat_members',
                );
                for (const row of rows.iterate()) {
                    if (!supportedChats.has(row.chat_id) || !knownUsers.has(row.user_id)) continue;
                    const inserted = await tx
                        .insert(chatMembers)
                        .values({
                            chatId: row.chat_id,
                            userId: row.user_id,
                            lastSeen: row.last_use ? new Date(row.last_use) : null,
                        })
                        .onConflictDoNothing()
                        .returning({ chatId: chatMembers.chatId });
                    memberCount += inserted.length;
                }
            }

            if (chatColumns.has('id') && chatColumns.has('memory')) {
                const rows = sqlite.query<LegacySummary, []>(
                    "SELECT id AS chat_id, 'memory' AS kind, memory AS content FROM chats WHERE memory IS NOT NULL AND memory <> ''",
                );
                for (const row of rows.iterate()) {
                    const inserted = await tx
                        .insert(summaries)
                        .values({ chatId: row.chat_id, kind: row.kind, content: row.content })
                        .onConflictDoNothing()
                        .returning({ chatId: summaries.chatId });
                    summaryCount += inserted.length;
                }
            }

            if (['chat_id', 'note_index', 'text'].every((column) => noteColumns.has(column))) {
                const rows = sqlite.query<LegacySummary, []>(
                    "SELECT chat_id, 'note:' || note_index AS kind, text AS content FROM chat_notes WHERE text IS NOT NULL AND text <> '' ORDER BY chat_id, note_index",
                );
                for (const row of rows.iterate()) {
                    const inserted = await tx
                        .insert(summaries)
                        .values({ chatId: row.chat_id, kind: row.kind, content: row.content })
                        .onConflictDoNothing()
                        .returning({ chatId: summaries.chatId });
                    summaryCount += inserted.length;
                }
            }

            if (optOutColumns.has('chat_id') && optOutColumns.has('user_id')) {
                const rows = sqlite.query<LegacyOptOut, []>(
                    'SELECT chat_id, user_id FROM chat_opt_out_users',
                );
                for (const row of rows.iterate()) {
                    const inserted = await tx
                        .insert(optOuts)
                        .values({ chatId: row.chat_id, userId: row.user_id })
                        .onConflictDoNothing()
                        .returning({ chatId: optOuts.chatId });
                    optOutCount += inserted.length;
                }
            }

            if (['scope_key', 'key', 'value'].every((column) => configColumns.has(column))) {
                const rows = sqlite.query<LegacyConfigEntry, []>(
                    'SELECT scope_key, key, value FROM config_entries',
                );
                for (const row of rows.iterate()) {
                    if (!legacyPromptKeys.has(row.key)) continue;
                    const inserted = await tx
                        .insert(settings)
                        .values({
                            ...promptScope(row.scope_key),
                            key: row.key,
                            value: promptValue.parse(JSON.parse(row.value)),
                        })
                        .onConflictDoNothing()
                        .returning({ key: settings.key });
                    if (row.key === 'profile.about') profileCount += inserted.length;
                    else promptCount += inserted.length;
                }
            }

            if (['chat_id', 'payload', 'names'].every((column) => characterColumns.has(column))) {
                const rows = sqlite.query<LegacyCharacter, []>(
                    'SELECT chat_id, payload, names FROM chat_characters',
                );
                for (const row of rows.iterate()) {
                    const inserted = await tx
                        .insert(settings)
                        .values({
                            scope: 'chat',
                            scopeId: String(row.chat_id),
                            key: 'character',
                            value: parseLegacyCharacter(row.payload, row.names),
                        })
                        .onConflictDoNothing()
                        .returning({ key: settings.key });
                    characterCount += inserted.length;
                }
            }

            return {
                users: userCount,
                chats: chatCount,
                chatMembers: memberCount,
                summaries: summaryCount,
                optOuts: optOutCount,
                prompts: promptCount,
                characterCards: characterCount,
                profileNotes: profileCount,
            };
        });
    } finally {
        sqlite.close();
    }
}

if (import.meta.main) {
    const connectionString = process.env.DATABASE_URL;
    const sqlitePath = process.argv[2];
    if (!connectionString || !sqlitePath)
        throw new Error('Usage: DATABASE_URL=... bun src/db/import-legacy.ts <sqlite-path>');
    const { db, close } = createDb(connectionString);
    try {
        console.log(await importLegacy(db, sqlitePath));
    } finally {
        await close();
    }
}
