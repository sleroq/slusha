import { resolve, sep } from 'node:path';
import type { BotCommand, LanguageCode } from 'grammy/types';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createAgentSessions, PostgresStorage } from './agent';
import { createOpenCodeCatalog } from './agent/models';
import type { ReminderActions } from './agent/reminders';
import { loadBundledSkills } from './agent/skills';
import { scheduleBackups } from './backup';
import { createBudgets } from './bot/budget';
import { findBusinessChat, isBusinessChatId } from './bot/business';
import { createAgentActions, createConversationHandler } from './bot/conversation';
import { readGroupTitle, reminderSource } from './bot/events';
import { createMessageInspector } from './bot/media-inspection';
import { readMemberActivity } from './bot/member-activity';
import { pendingRuns, resumeVisibleRequest, startRecovery } from './bot/recovery';
import { createCharacters } from './characters';
import { createNameGenerator } from './characters/generation';
import { createDb } from './db/client';
import { migrateDb } from './db/migrate';
import { createLinkReader } from './link-reader/client';
import { createSandbox } from './sandbox';
import { createSearch } from './search';
import { createConfigHandler, createSettings } from './settings';
import { createStickerDescriber, createStickers } from './stickers';
import { createIngestion } from './telegram/ingestion';
import { createTelegramApi, pollingApi } from './telegram/api';
import { createTelegramDelivery } from './telegram/delivery';
import { createTelegramPreviews } from './telegram/previews';
import { createTelegramTyping } from './telegram/typing';
import { startTelemetry } from './telemetry';

function required(name: string) {
    const value = process.env[name];
    if (!value) throw new Error(`Missing ${name}`);
    return value;
}

function limit(name: string, min = 1) {
    const value = process.env[name];
    if (!value) return undefined;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < min)
        throw new Error(`${name} must be an integer >= ${min}`);
    return parsed;
}

const botToken = required('BOT_TOKEN');
const creatorIdValue = process.env.BOT_CREATOR_ID;
if (creatorIdValue && !/^\d+$/.test(creatorIdValue))
    throw new Error('BOT_CREATOR_ID must be a positive Telegram user ID');
const creatorId = limit('BOT_CREATOR_ID');
if (!process.env.OPENCODE_API_KEY && process.env.OPENCODE_TOKEN)
    process.env.OPENCODE_API_KEY = process.env.OPENCODE_TOKEN;
required('OPENCODE_API_KEY');
const databaseUrl = required('DATABASE_URL');
const { db, sql, close: closeDb } = createDb(databaseUrl);
await migrateDb(db);
const sandboxEnabled = process.env.SANDBOX_ENABLED !== 'false';
const sandbox = createSandbox({
    db,
    readMembersReport: (chatId) => readMemberActivity(db, chatId),
});

const telegramApiRoot = process.env.TELEGRAM_API_ROOT ?? 'https://api.telegram.org';
const api = createTelegramApi(botToken, telegramApiRoot);
const me = await api.getMe();

function registerCommands(commands: BotCommand[], languageCode?: LanguageCode) {
    return Promise.all([
        api.setMyCommands(commands, { language_code: languageCode }),
        api.setMyCommands(
            commands.map((command) =>
                command.is_ephemeral ? { ...command, is_ephemeral: false } : command,
            ),
            { language_code: languageCode, scope: { type: 'all_private_chats' } },
        ),
    ]);
}

void Promise.all([
    registerCommands([
        { command: 'start', description: 'Приветствие и настройки' },
        { command: 'help', description: 'Список команд' },
        {
            command: 'trace',
            description: 'Открыть трассировку ответа (админ бота)',
            is_ephemeral: true,
        },
        { command: 'character', description: 'Выбор персонажа' },
        { command: 'budget', description: 'Остаток недельного лимита' },
        { command: 'optout', description: 'Отключить обработку ваших сообщений' },
        { command: 'optin', description: 'Включить обработку ваших сообщений' },
        { command: 'language', description: 'Язык чата (админ)' },
        { command: 'hatemode', description: 'Переключить хейтмод (админ)' },
        { command: 'shell', description: 'Включить/выключить shell (админ)' },
        { command: 'forget', description: 'Сбросить контекст (админ)' },
        { command: 'lobotomy', description: 'Сбросить контекст и файлы (админ)' },
    ]),
    registerCommands(
        [
            { command: 'start', description: 'Greet and open settings' },
            { command: 'help', description: 'Show command list' },
            {
                command: 'trace',
                description: 'Open the reply trace (bot admin)',
                is_ephemeral: true,
            },
            { command: 'character', description: 'View or change character' },
            { command: 'budget', description: 'Check weekly budget' },
            { command: 'optout', description: 'Stop sending your messages to AI' },
            { command: 'optin', description: 'Allow your messages again' },
            { command: 'language', description: 'Set chat language (admin)' },
            { command: 'hatemode', description: 'Toggle hatemode (admin)' },
            { command: 'shell', description: 'Toggle shell tool (admin)' },
            { command: 'forget', description: 'Reset conversation context (admin)' },
            { command: 'lobotomy', description: 'Reset context and files (admin)' },
        ],
        'en',
    ),
]).catch((error) => console.error('Could not register Telegram commands:', error));
const adminIds = (process.env.BOT_ADMIN_IDS ?? '').split(',').filter(Boolean).map(Number);
if (adminIds.some((id) => !Number.isSafeInteger(id) || id <= 0))
    throw new Error('BOT_ADMIN_IDS must be comma-separated Telegram user IDs');
const defaultAllowedChatIds = (process.env.ALLOWED_CHAT_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
if (
    defaultAllowedChatIds.some(
        (id) => !/^-?\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) === 0,
    )
)
    throw new Error('ALLOWED_CHAT_IDS must be comma-separated Telegram chat IDs');

const tracing = startTelemetry({
    LANGFUSE_PUBLIC_KEY: process.env.LANGFUSE_PUBLIC_KEY,
    LANGFUSE_SECRET_KEY: process.env.LANGFUSE_SECRET_KEY,
    LANGFUSE_BASE_URL: process.env.LANGFUSE_BASE_URL,
});
const models = createModels();
const catalog = createOpenCodeCatalog({ models, apiKey: process.env.OPENCODE_API_KEY! });
await catalog.refresh();
const defaultModel = process.env.DEFAULT_MODEL ?? 'deepseek-v4.1-flash';
const imageModels = catalog.imageModels;
const defaultWhitelistEnabled =
    process.env.WHITELIST_ENABLED === undefined
        ? defaultAllowedChatIds.length > 0
        : process.env.WHITELIST_ENABLED === 'true';
const settings = createSettings(db, {
    bundledSkills: await loadBundledSkills(),
    models: () => catalog.modelIds(),
    imageModels: () => [...catalog.imageModels],
    defaultModel,
    defaultStickerDescriptionModel: process.env.DEFAULT_STICKER_DESCRIPTION_MODEL,
    defaultShellEnabled: sandboxEnabled,
    defaultWhitelistEnabled,
    defaultAllowedChatIds,
});
const budgets = createBudgets(db, {
    user: limit('USER_WEEKLY_TOKENS'),
    chat: limit('CHAT_WEEKLY_TOKENS'),
});
const groupReplyAgeMs = (limit('GROUP_REPLY_MAX_AGE_SECONDS') ?? 900) * 1000;
const pending = await pendingRuns(db, groupReplyAgeMs);
const characters = createCharacters({
    db,
    generateNames: createNameGenerator({ models, settings, budgets }),
});
const delivery = createTelegramDelivery(db, api);
const previews = createTelegramPreviews({ api, botToken, telegramApiRoot });
const stickers = createStickers({
    db,
    api,
    describe: createStickerDescriber({ models, settings, previews, budgets }),
});
await stickers.syncBuiltins();
const typing = createTelegramTyping(api);
const readerSocket = process.env.LINK_READER_SOCKET;
const readPage = readerSocket ? createLinkReader(readerSocket) : undefined;
const actions = createAgentActions({
    db,
    api,
    delivery,
    typing,
    settings,
    stickers,
    readPage,
    creatorId,
    async shell(key, command) {
        if (!sandboxEnabled) throw new Error('Sandbox is disabled');
        let settingsChatId = key.chatId;
        let settingsUserId = 0;
        if (isBusinessChatId(key.chatId)) {
            const business = await findBusinessChat(db, key.chatId);
            if (!business) throw new Error('Business chat is unavailable');
            settingsChatId = business.ownerChatId;
            settingsUserId = business.ownerUserId;
        }
        const effective = await settings.resolve(settingsChatId, settingsUserId);
        if (!effective.shellEnabled) throw new Error('Shell is disabled in this chat');
        const result = await sandbox.execute({
            chatId: key.chatId,
            command,
            javascriptEnabled: effective.javascriptEnabled,
        });
        return `${result.stdout}\n${result.stderr}\nExit code: ${result.exitCode}`;
    },
});
const storage = await PostgresStorage.open(sql);
// Overdue tasks can wake as soon as sessions open, before the chat handler is ready.
const reminderHandler = Promise.withResolvers<ReminderActions['fire']>();
const sessions = await createAgentSessions({
    storage,
    models,
    skills: settings.skills,
    readAgentFile: (key) => sandbox.readAgentFile(key),
    availableStickers: (key) => stickers.palette(key.chatId),
    actions: {
        ...actions,
        inspectMessage: createMessageInspector({ db, previews }),
        search: createSearch(),
    },
    reminders: {
        source: (key) => reminderSource(db, settings, key),
        fire: async (...args) => (await reminderHandler.promise)(...args),
    },
    telemetry: tracing.telemetry,
    readGroupTitle: (chatId) => readGroupTitle(db, chatId),
    recoverOnStartup: async (key, hasVisibleEvent) => {
        let settingsChatId = key.chatId;
        if (isBusinessChatId(key.chatId)) {
            const business = await findBusinessChat(db, key.chatId);
            if (!business?.isEnabled || !business.canReply) return undefined;
            settingsChatId = business.ownerChatId;
        }
        if (!(await settings.isChatAllowed(settingsChatId))) return undefined;
        return resumeVisibleRequest(db, pending, key, hasVisibleEvent);
    },
});
const recovery = startRecovery(sessions, budgets, pending);
const processUpdate = createConversationHandler({
    db,
    api,
    delivery,
    previews,
    typing,
    botId: me.id,
    botUsername: me.username,
    botToken,
    creatorId,
    telegramApiRoot,
    settings,
    sessions,
    budgets,
    characters,
    stickers,
    imageModels,
    adminIds,
    groupReplyAgeMs,
    linkReaderEnabled: readPage !== undefined,
    lookupTrace: tracing.lookupTrace,
    webAppUrl: process.env.WEB_APP_URL,
    resetFiles: (chatId) => sandbox.resetFiles({ chatId }),
    waitForRecovery: (chatId, topicId) => recovery.waitForChat(chatId, topicId),
});
reminderHandler.resolve(processUpdate.processReminder);
const ingestion = createIngestion({
    db,
    processUpdate,
    api: pollingApi(api),
    botUsername: me.username,
    onError: (error) => console.error('Telegram ingestion:', error),
});
const configHandler = createConfigHandler({
    db,
    botToken,
    adminIds,
    settings,
    api,
    refreshModels: () => catalog.refresh(),
    modelDisplay: catalog.optionDisplay,
    reasoningLevels: catalog.reasoningLevels,
});
const webRoot = resolve('web/build');
const server = Bun.serve({
    hostname: process.env.WEB_HOST ?? '0.0.0.0',
    port: Number(process.env.WEB_PORT ?? 8080),
    maxRequestBodySize: 256 * 1024,
    async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === '/healthz') {
            if (!ingestion.isHealthy()) return new Response('unhealthy: polling', { status: 503 });
            if (!sessions.isHealthy()) return new Response('unhealthy: sessions', { status: 503 });
            try {
                await sql`SELECT 1`;
                return new Response('ok');
            } catch {
                return new Response('unhealthy: db', { status: 503 });
            }
        }

        if (url.pathname === '/api/config') return configHandler(request);
        if (url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });
        if (request.method !== 'GET' && request.method !== 'HEAD')
            return new Response('Method not allowed', { status: 405 });

        const relativePath = url.pathname === '/' ? '/index.html' : url.pathname;
        const path = resolve(webRoot, `.${relativePath}`);
        if (path !== webRoot && !path.startsWith(`${webRoot}${sep}`))
            return new Response('Not found', { status: 404 });

        const file = Bun.file(path);
        if (await file.exists()) {
            const headers = new Headers({ 'x-content-type-options': 'nosniff' });
            if (relativePath.startsWith('/assets/')) {
                headers.set('cache-control', 'public, max-age=31536000, immutable');
            } else if (relativePath.endsWith('.html')) {
                headers.set('cache-control', 'no-cache');
            }
            return new Response(file, { headers });
        }

        if (
            request.headers.get('accept')?.includes('text/html') &&
            !url.pathname.startsWith('/assets/')
        ) {
            const index = Bun.file(resolve(webRoot, 'index.html'));
            if (await index.exists())
                return new Response(index, {
                    headers: {
                        'cache-control': 'no-cache',
                        'x-content-type-options': 'nosniff',
                    },
                });
        }

        return new Response('Not found', { status: 404 });
    },
});

await ingestion.start();
const stopPendingReplies = processUpdate.startPendingReplies();
const dayMs = 24 * 60 * 60 * 1000;
let retaining: Promise<void> | undefined;
const retentionTimer = setInterval(() => {
    retaining ??= storage
        .retain(new Date(Date.now() - 30 * dayMs), BACKGROUND_CONTEXT)
        .catch((error) => console.error('Durable storage retention failed:', error))
        .finally(() => {
            retaining = undefined;
        });
}, dayMs);
const stopBackups = scheduleBackups({
    databaseUrl,
    backupDir: resolve(process.env.BACKUP_DIR ?? './backups'),
});
console.log(`Slusha started; web listening on ${server.hostname}:${server.port}`);
let stopping = false;
async function stop() {
    if (stopping) return;
    stopping = true;
    await server.stop();
    clearInterval(retentionTimer);
    await retaining;
    await stopBackups();
    const stopped = ingestion.stop();
    const repliesStopped = stopPendingReplies();
    await sessions.close();
    await recovery.done;
    await stopped;
    await repliesStopped;
    await stickers.close();
    await sandbox.close();
    await closeDb();
    await tracing.shutdown();
}
process.once('SIGTERM', () => {
    void stop();
});
process.once('SIGINT', () => {
    void stop();
});
