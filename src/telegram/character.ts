import { eq } from 'drizzle-orm';
import { GrammyError, InlineKeyboard, type Api } from 'grammy';
import type { CallbackQuery, InlineQuery, InlineQueryResultArticle } from 'grammy/types';
import { pageSize, type Character, type Characters } from '../characters';
import type { Db } from '../db/client';
import { chats } from '../db/schema';
import { t } from '../i18n';
import type { Settings } from '../settings';
import { createTelegramDelivery, telegramThreadOptions } from './delivery';

async function answerBestEffort(work: () => Promise<unknown>) {
    try {
        await work();
    } catch (error) {
        if (error instanceof GrammyError && error.error_code === 400) return;
        throw error;
    }
}

export function callbackChatId(data: string | undefined) {
    const match = /^set (-?\d+) (?:default|\d+)$/.exec(data ?? '');
    if (!match) return undefined;
    const id = Number(match[1]);
    if (!Number.isSafeInteger(id) || id === 0) return undefined;
    return id;
}

function searchButton(chatId: number, query = '') {
    return `@${chatId} ${query}`.slice(0, 256);
}

function keyboard(locale: string, chatId: number, selectedId?: number) {
    const result = new InlineKeyboard().switchInlineCurrent(
        t(locale, 'character-search-button'),
        searchButton(chatId),
    );
    if (selectedId !== undefined)
        result.text(t(locale, 'character-return-default'), `set ${chatId} default`);
    return result;
}

export function createCharacterHandler({
    db,
    api,
    delivery: providedDelivery,
    characters,
    settings,
    adminIds,
}: {
    db: Db;
    api: Api;
    delivery?: ReturnType<typeof createTelegramDelivery>;
    characters?: Characters;
    settings?: Settings;
    adminIds: readonly number[];
}) {
    const delivery = providedDelivery ?? createTelegramDelivery(db, api);

    async function localeFor(chatId: number, userId: number) {
        if (!settings) return 'en';
        return (await settings.resolve(chatId, userId)).locale;
    }

    async function current(chatId: number, userId = 0, topicId = 0, isTopicMessage = false) {
        const locale = await localeFor(chatId, userId);
        const topicOptions = telegramThreadOptions(topicId, isTopicMessage);
        if (!characters)
            return delivery.send(chatId, t(locale, 'character-unavailable'), topicOptions);
        const selected = await characters.get(chatId);
        return delivery.send(
            chatId,
            t(locale, 'character-current', { name: selected?.name.slice(0, 4000) ?? 'Слюша' }),
            { ...topicOptions, reply_markup: keyboard(locale, chatId, selected?.id) },
        );
    }

    async function inline(query: InlineQuery) {
        const words = query.query.trim().split(/\s+/);
        const match = /^@(-?\d+)$/.exec(words.shift() ?? '');
        const chatId = Number(match?.[1]);
        const validChat = Boolean(match && Number.isSafeInteger(chatId) && chatId !== 0);
        const locale = validChat ? await localeFor(chatId, query.from.id) : 'en';

        function article(id: string, title: string, text: string): InlineQueryResultArticle {
            return { type: 'article', id, title, input_message_content: { message_text: text } };
        }
        if (!validChat || !characters) {
            await answerBestEffort(() =>
                api.answerInlineQuery(
                    query.id,
                    [
                        article(
                            'help',
                            t(locale, 'character-inline-help-title'),
                            t(locale, 'character-inline-help-text'),
                        ),
                    ],
                    { cache_time: 0, is_personal: true },
                ),
            );
            return;
        }

        const offset = Number(query.offset);
        const page = Number.isSafeInteger(offset) && offset > 0 ? offset : 1;
        let excludeNsfw = true;
        const terms: string[] = [];
        for (let i = 0; i < words.length; i++) {
            if (words[i]?.toLowerCase() === '/nsfw') excludeNsfw = false;
            else if (words[i]) terms.push(words[i]!);
        }

        const search = terms.join(' ');
        const header = article(
            'header',
            t(locale, 'character-inline-header-title'),
            t(locale, 'character-inline-header-text'),
        );
        header.description = t(locale, 'character-inline-header-desc');
        header.reply_markup = new InlineKeyboard().switchInlineCurrent(
            t(locale, 'character-search-button'),
            searchButton(chatId, search),
        );
        let results: Awaited<ReturnType<Characters['search']>>;
        try {
            results = await characters.search(search, page, excludeNsfw);
        } catch {
            const error = article(
                'error',
                t(locale, 'character-inline-error-title'),
                t(locale, 'character-search-error'),
            );
            error.reply_markup = keyboard(locale, chatId);
            await answerBestEffort(() =>
                api.answerInlineQuery(query.id, [error], { cache_time: 0, is_personal: true }),
            );
            return;
        }

        const cards: InlineQueryResultArticle[] = [header];
        for (const character of results) {
            const link = `https://venus.chub.ai/characters/${character.path.split('/').map(encodeURIComponent).join('/')}`;
            const text =
                `${character.name}\n\n${character.description.slice(0, 3000)}\n\n${character.topics.join(', ').slice(0, 500)}\n${character.stars} ⭐\n${link}`.slice(
                    0,
                    4096,
                );
            const card = article(String(character.id), character.name.slice(0, 256), text);
            card.description = character.description.slice(0, 256);
            if (/^https:\/\//i.test(character.avatar)) card.thumbnail_url = character.avatar;
            const data = `set ${chatId} ${character.id}`;
            const actions = keyboard(locale, chatId);
            if (new TextEncoder().encode(data).length <= 64)
                actions.text(t(locale, 'character-set-button'), data);
            card.reply_markup = actions;
            cards.push(card);
        }

        if (!results.length)
            cards.push(
                article(
                    'empty',
                    t(locale, 'character-inline-empty-title'),
                    t(locale, 'character-inline-empty-text'),
                ),
            );
        await answerBestEffort(() =>
            api.answerInlineQuery(query.id, cards, {
                cache_time: 0,
                is_personal: true,
                next_offset: results.length === pageSize ? String(page + 1) : '',
            }),
        );
    }

    async function callback(query: CallbackQuery) {
        const chatId = callbackChatId(query.data);
        const locale = chatId !== undefined ? await localeFor(chatId, query.from.id) : 'en';
        let answer = t(locale, 'character-invalid-action');
        try {
            const value = query.data?.split(' ')[2];
            if (chatId !== undefined && value && characters) {
                const [chat] = await db
                    .select({ type: chats.type })
                    .from(chats)
                    .where(eq(chats.id, chatId))
                    .limit(1);

                let authorized = false;
                if (chat && adminIds.includes(query.from.id)) authorized = true;
                else if (chat?.type === 'private') authorized = query.from.id === chatId;
                else if (chat && (chat.type === 'group' || chat.type === 'supergroup')) {
                    const member = await api.getChatMember(chatId, query.from.id);
                    authorized = member.status === 'creator' || member.status === 'administrator';
                }

                if (!chat) answer = t(locale, 'character-chat-not-found');
                else if (!authorized) answer = t(locale, 'character-admin-only');
                else {
                    const previous = await characters.get(chatId);
                    const message = query.message;
                    const topicId = message?.message_thread_id ?? 0;
                    const topicOptions = telegramThreadOptions(
                        topicId,
                        message?.chat.type === 'supergroup' &&
                            message.chat.is_forum === true &&
                            message.is_topic_message === true,
                    );
                    if (value === 'default') {
                        await characters.clear(chatId);
                        const actions = keyboard(locale, chatId);
                        if (previous)
                            actions.text(
                                t(locale, 'character-restore-button', {
                                    name: previous.name,
                                }).slice(0, 64),
                                `set ${chatId} ${previous.id}`,
                            );
                        answer = t(locale, 'character-default-selected');
                        await delivery.send(
                            chatId,
                            t(locale, 'character-user-restored-default', {
                                user: query.from.first_name,
                            }),
                            { ...topicOptions, reply_markup: actions },
                        );
                    } else {
                        const id = Number(value);
                        if (Number.isSafeInteger(id) && id > 0) {
                            // Alias generation can outlast Telegram's callback deadline.
                            await answerBestEffort(() => api.answerCallbackQuery(query.id));
                            let selected: Character;
                            try {
                                selected = await characters.select(chatId, id, query.from.id);
                            } catch (error) {
                                console.error('Character selection failed', error);
                                await delivery.send(
                                    chatId,
                                    t(locale, 'character-select-error'),
                                    topicOptions,
                                );
                                return;
                            }
                            await delivery.send(
                                chatId,
                                t(locale, 'character-user-selected', {
                                    user: query.from.first_name,
                                    name: selected.name,
                                }).slice(0, 4096),
                                {
                                    ...topicOptions,
                                    reply_markup: keyboard(locale, chatId, selected.id),
                                },
                            );
                            return;
                        }
                    }
                }
            }
        } catch (error) {
            console.error('Character action failed', error);
            answer = t(locale, 'character-change-failed');
        }

        await answerBestEffort(() => api.answerCallbackQuery(query.id, { text: answer }));
    }

    return { current, inline, callback };
}
