import type { Models } from '@earendil-works/pi-ai/models';
import { createAgentSessions, PostgresStorage, type AgentSessionsOptions } from '../agent';
import type { ReminderActions } from '../agent/reminders';
import type { Sql } from '../db/client';
import type { createLinkReader } from '../link-reader/client';
import type { createSandbox } from '../sandbox';
import { createSearch } from '../search';
import { createTelegramDelivery } from '../telegram/delivery';
import { createTelegramPreviews } from '../telegram/previews';
import { createTelegramTyping } from '../telegram/typing';
import { findBusinessChat, isBusinessChatId } from './business';
import { createAgentActions, createWorkspace } from './actions';
import { createConversationHandler } from './conversation';
import { createRuns } from './runs';
import { defaultGroupReplyAgeMs } from './pending-replies';
import { readGroupTitle, reminderSource } from './events';
import { createMessageInspector } from './media-inspection';
import { pendingRuns, resumeVisibleRequest, startRecovery } from './recovery';

type RuntimeOptions = Omit<
    Parameters<typeof createConversationHandler>[0],
    'sessions' | 'typing' | 'delivery' | 'resetFiles' | 'linkReaderEnabled' | 'waitForRecovery'
> & {
    sql: Sql;
    models: Models;
    telemetry?: AgentSessionsOptions['telemetry'];
    sandbox: ReturnType<typeof createSandbox>;
    readPage?: ReturnType<typeof createLinkReader>;
};

export async function openBotRuntime(options: RuntimeOptions) {
    const {
        db,
        sql,
        api,
        settings,
        stickers,
        sandbox,
        readPage,
        creatorId,
        models,
        telemetry,
        groupReplyAgeMs = defaultGroupReplyAgeMs,
    } = options;

    const pending = await pendingRuns(db, groupReplyAgeMs);
    const delivery = createTelegramDelivery(db, api);
    const previews = options.previews ?? createTelegramPreviews(options);
    const typing = createTelegramTyping(api);
    const actions = createAgentActions({
        db,
        api,
        delivery,
        typing,
        settings,
        stickers,
        readPage,
        creatorId,
        ...createWorkspace(db, settings, sandbox, previews),
    });

    const storage = await PostgresStorage.open(sql);
    // Overdue tasks can wake as soon as sessions open, before the chat handler is ready.
    const reminderHandler = Promise.withResolvers<ReminderActions['fire']>();
    const sessions = await createAgentSessions({
        storage,
        models,
        skills: settings.skills,
        supportsAudio: (id) => settings.audioModels.includes(id),
        readAgentFile: (key) => sandbox.readAgentFile(key),
        availableStickers: stickers ? (key) => stickers.palette(key.chatId) : undefined,
        actions: {
            ...actions,
            inspectMessage: createMessageInspector({ db, previews }),
            search: createSearch(),
        },
        reminders: {
            source: (key) => reminderSource(db, settings, key),
            fire: async (...args) => (await reminderHandler.promise)(...args),
        },
        telemetry,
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

    const recovery = startRecovery(sessions, createRuns(db), pending);
    const processUpdate = createConversationHandler({
        ...options,
        delivery,
        previews,
        typing,
        sessions,
        linkReaderEnabled: readPage !== undefined,
        resetFiles: (chatId) => sandbox.resetFiles({ chatId }),
        waitForRecovery: recovery.waitForChat,
    });
    reminderHandler.resolve(processUpdate.processReminder);
    return { actions, sessions, processUpdate, recovery, storage };
}
