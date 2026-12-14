import { sql } from 'drizzle-orm';
import {
    bigint,
    bigserial,
    boolean,
    customType,
    date,
    doublePrecision,
    index,
    integer,
    jsonb,
    pgTable,
    primaryKey,
    text,
    timestamp,
    unique,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
    dataType() {
        return 'bytea';
    },
});

export const users = pgTable('users', {
    id: bigint('id', { mode: 'number' }).primaryKey(),
    username: text('username'),
    firstName: text('first_name').notNull(),
    info: jsonb('info').notNull(),
    lastSeen: timestamp('last_seen', { withTimezone: true }),
});

export const chats = pgTable('chats', {
    id: bigint('id', { mode: 'number' }).primaryKey(),
    type: text('type').notNull(),
    info: jsonb('info').notNull(),
    sendBlocked: boolean('send_blocked').default(false).notNull(),
    telegramContext: text('telegram_context'),
    telegramContextCheckedAt: timestamp('telegram_context_checked_at', { withTimezone: true }),
});

export const updates = pgTable(
    'updates',
    {
        id: bigint('id', { mode: 'number' }).primaryKey(),
        payload: jsonb('payload').notNull(),
        receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow(),
        status: text('status').default('pending'),
    },
    (table) => [index('updates_status_received_idx').on(table.status, table.receivedAt)],
);

export const events = pgTable(
    'events',
    {
        id: bigserial('id', { mode: 'number' }).primaryKey(),
        updateId: bigint('update_id', { mode: 'number' }).unique(),
        reminderId: text('reminder_id').unique(),
        chatId: bigint('chat_id', { mode: 'number' }).notNull(),
        topicId: bigint('topic_id', { mode: 'number' }).default(0).notNull(),
        messageId: bigint('message_id', { mode: 'number' }),
        userId: bigint('user_id', { mode: 'number' }),
        kind: text('kind').notNull(),
        payload: jsonb('payload').notNull(),
        occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
        optedOut: boolean('opted_out').default(false).notNull(),
        released: boolean('released').default(false).notNull(),
        searchText: text('search_text').generatedAlwaysAs(
            sql`btrim(coalesce(payload->>'text', '') || ' ' || coalesce(payload->>'caption', '') || ' ' || coalesce(payload->>'telegramSummary', '') || ' ' || coalesce(payload->'message'->>'telegramSummary', '') || ' ' || coalesce(payload->>'before', '') || ' ' || coalesce(payload->'message'->>'text', '') || ' ' || coalesce(payload->'message'->>'caption', '') || ' ' || coalesce(payload->'from'->>'first_name', '') || ' ' || coalesce(payload->'from'->>'username', '') || ' ' || coalesce(payload->'sender_chat'->>'title', '') || ' ' || coalesce(payload->'message'->'from'->>'first_name', '') || ' ' || coalesce(payload->'message'->'from'->>'username', '') || ' ' || coalesce(payload->'user'->>'first_name', '') || ' ' || coalesce(payload->'user'->>'username', ''))`,
        ),
    },
    (table) => [
        index('events_chat_message_idx').on(table.chatId, table.messageId),
        index('events_hidden_idx')
            .on(table.chatId, table.topicId, table.id)
            .where(sql`${table.optedOut} AND NOT ${table.released}`),
        index('events_chat_topic_id_idx').on(table.chatId, table.topicId, table.id),
        index('events_chat_topic_message_idx').on(table.chatId, table.topicId, table.messageId),
        index('events_chat_topic_reply_idx')
            .on(
                table.chatId,
                table.topicId,
                sql`(${table.payload}->'reply_to_message'->>'message_id')`,
                table.id,
            )
            .where(
                sql`${table.kind} in ('message', 'bot_message') and (${table.payload}->'reply_to_message'->>'message_id') is not null`,
            ),
        index('events_chat_topic_occurred_idx').on(table.chatId, table.topicId, table.occurredAt),
        index('events_chat_occurred_idx').on(table.chatId, table.occurredAt),
    ],
);

export const pendingChatReplies = pgTable(
    'pending_chat_replies',
    {
        chatId: bigint('chat_id', { mode: 'number' }).notNull(),
        topicId: bigint('topic_id', { mode: 'number' }).notNull(),
        triggerEventId: bigint('trigger_event_id', { mode: 'number' }).notNull(),
        eventId: bigint('event_id', { mode: 'number' }).notNull(),
        reason: text('reason').notNull(),
        dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.chatId, table.topicId] }),
        index('pending_chat_replies_due_at_idx').on(table.dueAt),
    ],
);

export const replyTraces = pgTable(
    'reply_traces',
    {
        chatId: bigint('chat_id', { mode: 'number' }).notNull(),
        messageId: bigint('message_id', { mode: 'number' }).notNull(),
        traceId: text('trace_id').notNull(),
    },
    (table) => [primaryKey({ columns: [table.chatId, table.messageId] })],
);

export const conversations = pgTable(
    'conversations',
    {
        chatId: bigint('chat_id', { mode: 'number' }).notNull(),
        topicId: bigint('topic_id', { mode: 'number' }).default(0).notNull(),
        sessionId: text('session_id').notNull(),
        contextEventId: bigint('context_event_id', { mode: 'number' }).default(0).notNull(),
        generation: bigint('generation', { mode: 'number' }).default(0).notNull(),
        pendingRotation: boolean('pending_rotation').default(false).notNull(),
        pendingReset: bigint('pending_reset', { mode: 'number' }),
        pendingRunEventId: bigint('pending_run_event_id', { mode: 'number' }),
        accountedInput: bigint('accounted_input', { mode: 'number' }).default(0).notNull(),
        accountedOutput: bigint('accounted_output', { mode: 'number' }).default(0).notNull(),
        accountedCacheRead: bigint('accounted_cache_read', { mode: 'number' }).default(0).notNull(),
        accountedCostUsd: doublePrecision('accounted_cost_usd').default(0),
    },
    (table) => [primaryKey({ columns: [table.chatId, table.topicId] })],
);

export const settings = pgTable(
    'settings',
    {
        scope: text('scope').notNull(),
        scopeId: text('scope_id').notNull(),
        key: text('key').notNull(),
        value: jsonb('value').notNull(),
    },
    (table) => [primaryKey({ columns: [table.scope, table.scopeId, table.key] })],
);

export const optOuts = pgTable(
    'opt_outs',
    {
        chatId: bigint('chat_id', { mode: 'number' }).notNull(),
        userId: bigint('user_id', { mode: 'number' }).notNull(),
    },
    (table) => [primaryKey({ columns: [table.chatId, table.userId] })],
);

export const usage = pgTable(
    'usage',
    {
        accountType: text('account_type').notNull(),
        accountId: bigint('account_id', { mode: 'number' }).notNull(),
        weekStart: date('week_start').notNull(),
        inputTokens: bigint('input_tokens', { mode: 'number' }).default(0).notNull(),
        outputTokens: bigint('output_tokens', { mode: 'number' }).default(0).notNull(),
        cacheReadTokens: bigint('cache_read_tokens', { mode: 'number' }).default(0).notNull(),
    },
    (table) => [primaryKey({ columns: [table.accountType, table.accountId, table.weekStart] })],
);

export const chatCosts = pgTable(
    'chat_costs',
    {
        chatId: bigint('chat_id', { mode: 'number' }).notNull(),
        weekStart: date('week_start').notNull(),
        costUsd: doublePrecision('cost_usd').notNull(),
    },
    (table) => [primaryKey({ columns: [table.chatId, table.weekStart] })],
);

export const chatMembers = pgTable(
    'chat_members',
    {
        chatId: bigint('chat_id', { mode: 'number' }).notNull(),
        userId: bigint('user_id', { mode: 'number' }).notNull(),
        lastSeen: timestamp('last_seen', { withTimezone: true }).defaultNow(),
    },
    (table) => [
        primaryKey({ columns: [table.chatId, table.userId] }),
        index('chat_members_user_idx').on(table.userId),
    ],
);

export const workspaces = pgTable('workspaces', {
    chatId: bigint('chat_id', { mode: 'number' }).primaryKey(),
    snapshot: bytea('snapshot').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const stickers = pgTable(
    'stickers',
    {
        fileUniqueId: text('file_unique_id').primaryKey(),
        fileId: text('file_id').notNull(),
        thumbnailFileId: text('thumbnail_file_id'),
        ref: text('ref').unique(),
        emoji: text('emoji'),
        setName: text('set_name'),
        kind: text('kind').notNull(),
        description: text('description'),
        descriptionAttempts: integer('description_attempts').default(0).notNull(),
        builtin: boolean('builtin').default(false).notNull(),
        createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
        updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    },
    (table) => [index('stickers_builtin_idx').on(table.builtin)],
);

export const chatStickers = pgTable(
    'chat_stickers',
    {
        chatId: bigint('chat_id', { mode: 'number' }).notNull(),
        fileUniqueId: text('file_unique_id')
            .notNull()
            .references(() => stickers.fileUniqueId, { onDelete: 'cascade' }),
        useCount: integer('use_count').default(0).notNull(),
        likeCount: integer('like_count').default(0).notNull(),
        botSentCount: integer('bot_sent_count').default(0).notNull(),
        botLikeCount: integer('bot_like_count').default(0).notNull(),
        botUnlikedStreak: integer('bot_unliked_streak').default(0).notNull(),
        firstUsedAt: timestamp('first_used_at', { withTimezone: true }).defaultNow().notNull(),
        lastUsedAt: timestamp('last_used_at', { withTimezone: true }).defaultNow().notNull(),
        lastLikedAt: timestamp('last_liked_at', { withTimezone: true }),
        lastBotSentAt: timestamp('last_bot_sent_at', { withTimezone: true }),
    },
    (table) => [
        primaryKey({ columns: [table.chatId, table.fileUniqueId] }),
        index('chat_stickers_chat_idx').on(table.chatId),
    ],
);

export const businessConnections = pgTable('business_connections', {
    id: text('id').primaryKey(),
    userId: bigint('user_id', { mode: 'number' }).notNull(),
    userChatId: bigint('user_chat_id', { mode: 'number' }).notNull(),
    isEnabled: boolean('is_enabled').notNull(),
    canReply: boolean('can_reply').default(false).notNull(),
    canReadMessages: boolean('can_read_messages').default(false).notNull(),
    rights: jsonb('rights'),
    connectedAt: timestamp('connected_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const businessChats = pgTable(
    'business_chats',
    {
        chatId: bigint('chat_id', { mode: 'number' })
            .primaryKey()
            .default(sql`nextval('business_chat_id_seq')`),
        businessConnectionId: text('business_connection_id')
            .notNull()
            .references(() => businessConnections.id, { onDelete: 'restrict' }),
        ownerUserId: bigint('owner_user_id', { mode: 'number' }).notNull(),
        peerChatId: bigint('peer_chat_id', { mode: 'number' }).notNull(),
        pendingReplyEventId: bigint('pending_reply_event_id', { mode: 'number' }).references(
            () => events.id,
            { onDelete: 'set null' },
        ),
        pendingReplyAt: timestamp('pending_reply_at', { withTimezone: true }),
        secretaryActiveUntil: timestamp('secretary_active_until', { withTimezone: true }),
        createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    },
    (table) => [
        unique('business_chats_owner_peer_unique').on(table.ownerUserId, table.peerChatId),
        index('business_chats_pending_reply_idx')
            .on(table.pendingReplyAt)
            .where(sql`${table.pendingReplyEventId} is not null`),
    ],
);
