import { and, eq, or } from 'drizzle-orm';
import type { Api } from 'grammy';
import type { Message } from 'grammy/types';
import type { AgentKey, AgentSessions } from '../agent';
import type { Characters } from '../characters';
import type { Db } from '../db/client';
import { conversations, events, optOuts } from '../db/schema';
import { isSupportedLocale, t } from '../i18n';
import type { Settings } from '../settings';
import type { createCharacterHandler } from '../telegram/character';
import type { createTelegramDelivery } from '../telegram/delivery';
import type { TraceLookup } from '../telemetry/trace-url';
import type { Budgets } from './budget';
import { commandName, hiddenEditedMessage, messageText, type Event } from './events';
import { findReplyTrace } from './reply-traces';

type Delivery = ReturnType<typeof createTelegramDelivery>;
type CharacterHandler = ReturnType<typeof createCharacterHandler>;
type SendOptions = Parameters<Api['sendMessage']>[2];

export type CommandHandlerDeps = {
    db: Db;
    delivery: Delivery;
    settings: Settings;
    sessions: AgentSessions;
    budgets: Budgets;
    characters?: Characters;
    characterHandler: CharacterHandler;
    adminIds: readonly number[];
    lookupTrace?: TraceLookup;
    webAppUrl?: string;
    resetFiles(chatId: number): Promise<void>;
    ensureCursor(key: AgentKey): Promise<typeof conversations.$inferSelect>;
};

function budgetBar(locale: string, remaining: number | null) {
    if (remaining === null) return t(locale, 'budget-not-configured');
    const filled = Math.round(remaining / 10);
    return `${'▰'.repeat(filled)}${'▱'.repeat(10 - filled)} ${Math.round(remaining)}%`;
}

function escapeHtml(value: string) {
    return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function formatJsonInspect(message: Message, updateId: number | null): string {
    const summary: string[] = [];
    const chatTitle = 'title' in message.chat ? message.chat.title : undefined;
    const chatMeta = chatTitle
        ? `${escapeHtml(message.chat.type)}, ${escapeHtml(chatTitle)}`
        : escapeHtml(message.chat.type);
    summary.push(`Chat ID: <code>${message.chat.id}</code> (${chatMeta})`);

    if (message.message_thread_id !== undefined) {
        summary.push(`Topic ID: <code>${message.message_thread_id}</code>`);
    }
    if (message.from) {
        const label = message.from.username ? `@${message.from.username}` : message.from.first_name;
        summary.push(`User ID: <code>${message.from.id}</code> (${escapeHtml(label)})`);
    }
    if (message.sender_chat) {
        summary.push(`Sender chat ID: <code>${message.sender_chat.id}</code>`);
    }
    summary.push(`Message ID: <code>${message.message_id}</code>`);

    const reply = message.reply_to_message;
    if (reply) {
        summary.push(`Reply message ID: <code>${reply.message_id}</code>`);
        if (reply.from) {
            const label = reply.from.username ? `@${reply.from.username}` : reply.from.first_name;
            summary.push(`Reply user ID: <code>${reply.from.id}</code> (${escapeHtml(label)})`);
        }
        if (reply.sender_chat) {
            summary.push(`Reply sender chat ID: <code>${reply.sender_chat.id}</code>`);
        }
    }

    const header = `${summary.join('\n')}\n\n`;
    const openTag = '<pre><code class="language-json">';
    const closeTag = '</code></pre>';
    const rawJson = JSON.stringify({ update_id: updateId, message }, null, 2);
    const budget = Math.max(0, 4096 - header.length - openTag.length - closeTag.length);

    let body = escapeHtml(rawJson);
    if (body.length > budget) {
        const suffix = '\n... (truncated)';
        let cut = Math.max(0, budget - suffix.length);
        const lastAmp = body.lastIndexOf('&', cut);
        if (lastAmp !== -1 && lastAmp > cut - 5 && !body.slice(lastAmp, cut).includes(';')) {
            cut = lastAmp;
        }
        body = `${body.slice(0, cut)}${suffix}`;
    }

    return `${header}${openTag}${body}${closeTag}`;
}

export function createCommandHandler(deps: CommandHandlerDeps) {
    const { db, delivery, settings, sessions, budgets, characters, characterHandler } = deps;

    async function isAdmin(message: Message) {
        const userId = message.from?.id;
        if (!userId) return false;
        if (message.chat.type === 'private' || deps.adminIds.includes(userId)) return true;
        const member = await delivery.getChatMember(message.chat.id, userId);
        return member.status === 'creator' || member.status === 'administrator';
    }

    async function handleTrace(message: Message) {
        const sender = message.from;
        if (!sender || message.sender_chat || !deps.adminIds.includes(sender.id)) return;
        const userId = sender.id;
        const chatId = message.chat.id;
        if (message.chat.type !== 'private' && !(await settings.isChatAllowed(chatId))) return;
        const { locale } = await settings.resolve(chatId, userId);
        function send(text: string) {
            return delivery.sendEphemeralReply(message, userId, text);
        }

        const reply = message.reply_to_message;
        if (reply?.chat.id !== chatId) {
            await send(t(locale, 'trace-usage'));
            return;
        }
        // Telegram can assign a thread to the command even when the original had none.
        const traceId = await findReplyTrace(db, chatId, reply.message_id);
        const { lookupTrace } = deps;
        if (!traceId || !lookupTrace) {
            await send(t(locale, traceId ? 'trace-unavailable' : 'trace-missing'));
            return;
        }

        let result = await lookupTrace(traceId);
        if (result.status !== 'pending') {
            await send(result.status === 'ready' ? result.url : t(locale, 'trace-unavailable'));
            return;
        }

        const pending = await send(t(locale, 'trace-pending'));
        if (pending?.ephemeral_message_id === undefined) return;
        for (const delay of [1000, 2000, 4000, 8000, 8000]) {
            await Bun.sleep(delay);
            result = await lookupTrace(traceId);
            if (result.status !== 'pending') break;
        }
        const text =
            result.status === 'ready'
                ? result.url
                : t(locale, result.status === 'pending' ? 'trace-timeout' : 'trace-unavailable');
        await delivery.editEphemeralReply(chatId, userId, pending.ephemeral_message_id, text);
    }

    async function handleOptOut(
        key: AgentKey,
        userId: number,
        updateId: number | null,
        locale: string,
        topicOptions: SendOptions,
    ) {
        await db.transaction(async (tx) => {
            await tx.insert(optOuts).values({ chatId: key.chatId, userId }).onConflictDoNothing();
            await tx
                .update(events)
                .set({ released: false })
                .where(
                    and(
                        eq(events.chatId, key.chatId),
                        eq(events.userId, userId),
                        eq(events.optedOut, true),
                    ),
                );
        });

        const affected = await db
            .select({ id: events.id, topicId: events.topicId })
            .from(events)
            .where(
                and(
                    eq(events.chatId, key.chatId),
                    eq(events.userId, userId),
                    or(
                        eq(events.optedOut, true),
                        and(eq(events.kind, 'edit'), hiddenEditedMessage),
                    ),
                ),
            );
        const topics = new Map<number, number[]>();
        for (const row of affected) {
            const ids = topics.get(row.topicId) ?? [];
            ids.push(row.id);
            topics.set(row.topicId, ids);
        }
        for (const [topicId, ids] of topics) {
            await sessions.redact({ chatId: key.chatId, topicId }, ids, String(updateId));
        }

        await delivery.send(key.chatId, t(locale, 'optout-done'), topicOptions);
    }

    async function handleCharacterCommand(
        message: Message,
        key: AgentKey,
        userId: number,
        locale: string,
        topicOptions: SendOptions,
    ) {
        if (!characters) {
            await delivery.send(key.chatId, t(locale, 'character-unavailable'), topicOptions);
            return;
        }
        const args = messageText(message).trim().split(/\s+/).slice(1);

        if (args[0] === 'search' && args.length > 1) {
            let text: string;
            try {
                const results = await characters.search(args.slice(1).join(' '));
                text =
                    results
                        .map((item) => `${item.id}: ${item.name}`)
                        .join('\n')
                        .slice(0, 4000) || t(locale, 'character-none-found');
            } catch {
                text = t(locale, 'character-search-error');
            }
            await delivery.send(key.chatId, text, topicOptions);
            return;
        }

        if (args[0] === 'set' || args[0] === 'default') {
            if (!(await isAdmin(message))) {
                await delivery.send(key.chatId, t(locale, 'admin-only'), topicOptions);
                return;
            }
            if (args[0] === 'default') {
                await characters.clear(key.chatId);
                await delivery.send(
                    key.chatId,
                    t(locale, 'character-default-active'),
                    topicOptions,
                );
                return;
            }

            const id = Number(args[1]);
            if (!Number.isSafeInteger(id) || id <= 0) {
                await delivery.send(key.chatId, t(locale, 'character-set-usage'), topicOptions);
                return;
            }
            let text: string;
            try {
                const selected = await characters.select(key.chatId, id, userId);
                text = t(locale, 'character-selected', { name: selected.name });
            } catch {
                text = t(locale, 'character-select-error');
            }
            await delivery.send(key.chatId, text, topicOptions);
            return;
        }

        await characterHandler.current(key.chatId, userId, key.topicId);
    }

    async function handleSettingCommand(
        name: '/language' | '/hatemode' | '/shell',
        message: Message,
        key: AgentKey,
        locale: string,
        hateMode: boolean,
        topicOptions: SendOptions,
    ) {
        const allowed =
            name === '/shell'
                ? message.from && !message.sender_chat && deps.adminIds.includes(message.from.id)
                : await isAdmin(message);
        if (!allowed) {
            const notice = name === '/shell' ? 'shell-admin-only' : 'admin-only';
            await delivery.send(key.chatId, t(locale, notice), topicOptions);
            return;
        }

        const target = { scope: 'chat', chatId: key.chatId } as const;
        if (name === '/language') {
            const nextLocale = messageText(message).trim().split(/\s+/)[1];
            if (!nextLocale || !isSupportedLocale(nextLocale)) {
                await delivery.send(key.chatId, t(locale, 'language-usage'), topicOptions);
                return;
            }
            await settings.setOption(target, 'locale', nextLocale);
            await delivery.send(
                key.chatId,
                t(nextLocale, 'language-set', { locale: nextLocale }),
                topicOptions,
            );
            return;
        }
        if (name === '/shell') {
            const mode = messageText(message).trim().split(/\s+/)[1];
            if (mode !== 'on' && mode !== 'off') {
                await delivery.send(key.chatId, t(locale, 'shell-usage'), topicOptions);
                return;
            }
            await settings.setOption(target, 'shellEnabled', mode === 'on');
            await delivery.send(key.chatId, t(locale, 'shell-set', { mode }), topicOptions);
            return;
        }
        await settings.setOption(target, 'hateMode', !hateMode);
        await delivery.send(
            key.chatId,
            t(locale, hateMode ? 'hatemode-off' : 'hatemode-on'),
            topicOptions,
        );
    }

    async function handleResetCommand(
        name: '/forget' | '/lobotomy',
        message: Message,
        event: Event,
        key: AgentKey,
        locale: string,
        topicOptions: SendOptions,
    ) {
        if (!(await isAdmin(message))) {
            await delivery.send(key.chatId, t(locale, 'admin-only'), topicOptions);
            return;
        }
        if (name === '/lobotomy') {
            if (messageText(message).trim().split(/\s+/)[1] !== 'confirm') {
                await delivery.send(key.chatId, t(locale, 'lobotomy-confirm'), topicOptions);
                return;
            }
            try {
                await deps.resetFiles(key.chatId);
            } catch {
                await delivery.send(key.chatId, t(locale, 'lobotomy-reset-failed'), topicOptions);
                return;
            }
        }

        const current = await deps.ensureCursor(key);
        await db
            .update(conversations)
            .set({ pendingReset: event.id })
            .where(
                and(eq(conversations.chatId, key.chatId), eq(conversations.topicId, key.topicId)),
            );
        await sessions.reset(key);
        await sessions.mark(
            key,
            { generation: current.generation + 1, eventId: event.id },
            `reset:${crypto.randomUUID()}`,
        );
        await db
            .update(conversations)
            .set({
                contextEventId: event.id,
                generation: current.generation + 1,
                pendingRotation: false,
                pendingReset: null,
            })
            .where(
                and(eq(conversations.chatId, key.chatId), eq(conversations.topicId, key.topicId)),
            );

        await delivery.send(key.chatId, t(locale, 'session-reset'), topicOptions);
    }

    async function handleCommand(message: Message, event: Event) {
        const key = { chatId: event.chatId, topicId: event.topicId };
        const name = commandName(message);
        const userId = message.from?.id;
        if (!userId) return;

        const resolved = await settings.resolve(key.chatId, userId);
        const locale = resolved.locale;
        const topicOptions: SendOptions = key.topicId
            ? { message_thread_id: key.topicId }
            : undefined;

        if (name === '/optout') {
            await handleOptOut(key, userId, event.updateId, locale, topicOptions);
        } else if (name === '/optin') {
            await db
                .delete(optOuts)
                .where(and(eq(optOuts.chatId, key.chatId), eq(optOuts.userId, userId)));
            await delivery.send(key.chatId, t(locale, 'optin-done'), topicOptions);
        } else if (name === '/budget') {
            const remaining = await budgets.status(key.chatId, userId);
            await delivery.send(
                key.chatId,
                t(locale, 'budget-status', {
                    user: budgetBar(locale, remaining.user),
                    chat: budgetBar(locale, remaining.chat),
                }),
                topicOptions,
            );
        } else if (name === '/help') {
            await delivery.send(key.chatId, t(locale, 'help'), topicOptions);
        } else if (name === '/json') {
            await delivery.send(key.chatId, formatJsonInspect(message, event.updateId), {
                ...topicOptions,
                parse_mode: 'HTML',
            });
        } else if (name === '/character') {
            await handleCharacterCommand(message, key, userId, locale, topicOptions);
        } else if (name === '/language' || name === '/hatemode' || name === '/shell') {
            await handleSettingCommand(name, message, key, locale, resolved.hateMode, topicOptions);
        } else if (name === '/forget' || name === '/lobotomy') {
            await handleResetCommand(name, message, event, key, locale, topicOptions);
        } else if (name === '/start') {
            const { startMessage } = resolved;
            if (deps.webAppUrl && message.chat.type === 'private') {
                await delivery.send(key.chatId, startMessage, {
                    ...topicOptions,
                    reply_markup: {
                        inline_keyboard: [
                            [
                                {
                                    text: t(locale, 'settings-button'),
                                    web_app: { url: deps.webAppUrl },
                                },
                            ],
                        ],
                    },
                });
            } else {
                await delivery.send(key.chatId, startMessage, topicOptions);
            }
        }
    }

    return { handleCommand, handleTrace };
}
