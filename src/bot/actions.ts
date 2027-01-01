import type { Api } from 'grammy';
import type { Message } from 'grammy/types';
import { z } from 'zod';
import type { AgentActions, AgentKey } from '../agent';
import type { Db } from '../db/client';
import { events } from '../db/schema';
import type { LinkReadOptions } from '../link-reader/client';
import type { createSandbox } from '../sandbox';
import type { Settings } from '../settings';
import type { Stickers } from '../stickers';
import { traceDeliveredReplies } from '../telemetry/chat';
import { createTelegramDelivery, telegramThreadOptions } from '../telegram/delivery';
import type { TelegramTyping } from '../telegram/typing';
import { findBusinessChat, isBusinessChatId, markSecretaryActivity } from './business';
import {
    canDirectMessage,
    groupDirectMessageRecipient,
    isOptedOut,
    messageRef,
    pendingEvent,
    requestsDirectMessage,
    resolveVisibleMessage,
    storedMessage,
    storedReminder,
} from './events';
import { searchHistory } from './history';
import { requestedLinks } from './link-requests';
import { recordReplyTraces } from './reply-traces';

const reactionEmoji = z.enum([
    '❤',
    '👍',
    '👎',
    '🔥',
    '🥰',
    '😁',
    '🤔',
    '🤯',
    '😢',
    '🎉',
    '🤮',
    '💩',
    '🤡',
    '🥱',
    '🐳',
    '❤‍🔥',
    '💯',
    '🏆',
    '💔',
    '🍓',
    '💋',
    '🖕',
    '😴',
    '😭',
    '🤓',
    '😨',
    '🫡',
    '💅',
    '💊',
    '😎',
    '😡',
]);

export async function canDeliverGroupReminder(
    db: Db,
    settings: Settings,
    originChatId: number,
    userId: number,
) {
    return (
        (await settings.isChatAllowed(originChatId)) &&
        !(await isOptedOut(db, originChatId, userId)) &&
        (await canDirectMessage(db, settings, userId))
    );
}

export async function rememberDelivery(
    db: Db,
    destination: AgentKey,
    message: Message,
    traceId?: string,
) {
    await db.transaction(async (tx) => {
        await tx.insert(events).values({
            ...destination,
            messageId: message.message_id,
            userId: message.from?.id,
            kind: 'bot_message',
            payload: message,
            occurredAt: new Date(message.date * 1000),
            optedOut: false,
        });
        await recordReplyTraces(tx, destination.chatId, [message.message_id], traceId);
        if (isBusinessChatId(destination.chatId)) {
            await markSecretaryActivity(tx, destination.chatId, new Date(message.date * 1000));
        }
    });
}

async function resolveDeliveryTarget(
    db: Db,
    settings: Settings,
    key: AgentKey,
    input: { dm?: boolean; targetRef?: string },
) {
    if (isBusinessChatId(key.chatId)) {
        if (input.dm)
            throw new Error('Private requester messages are not supported in business chats');
        const business = await findBusinessChat(db, key.chatId);
        if (!business?.isEnabled || !business.canReply)
            throw new Error('Business connection is no longer active or cannot reply');
        if (!(await settings.isChatAllowed(business.ownerChatId)))
            throw new Error('Business account is not allowed');
        const sendOptions: Pick<
            NonNullable<Parameters<Api['sendMessage']>[2]>,
            'business_connection_id' | 'message_thread_id' | 'reply_parameters'
        > = { business_connection_id: business.connectionId };
        if (input.targetRef !== undefined) {
            const messageId = await resolveVisibleMessage(db, key, input.targetRef);
            sendOptions.reply_parameters = { message_id: messageId };
        }
        return {
            destination: key,
            telegramChatId: business.peerChatId,
            directMessage: false,
            sendOptions,
        };
    }

    const pending = await pendingEvent(db, key);
    const directMessage =
        Boolean(input.dm) ||
        Boolean(
            pending && requestsDirectMessage(pending.trigger ?? pending.event, pending.chatType),
        );
    const reminder =
        pending?.event.kind === 'reminder'
            ? storedReminder.parse(pending.event.payload)
            : undefined;
    let destination = key;
    const sendOptions: Pick<
        NonNullable<Parameters<Api['sendMessage']>[2]>,
        'business_connection_id' | 'message_thread_id' | 'reply_parameters'
    > = {};
    if (directMessage) {
        const userId =
            pending &&
            (await groupDirectMessageRecipient(db, settings, {
                event: pending.trigger ?? pending.event,
                chatType: pending.chatType,
            }));
        if (userId === undefined) throw new Error('The requester cannot receive private messages');
        destination = { chatId: userId, topicId: 0 };
    } else if (reminder?.originChatId !== undefined) {
        if (!(await canDeliverGroupReminder(db, settings, reminder.originChatId, key.chatId)))
            throw new Error('The requester cannot receive this private reminder');
    } else {
        const isTopicMessage =
            pending?.event.kind === 'message' &&
            storedMessage.parse(pending.event.payload).is_topic_message === true;
        Object.assign(sendOptions, telegramThreadOptions(key.topicId, isTopicMessage));
        if (input.targetRef !== undefined) {
            const messageId = await resolveVisibleMessage(db, key, input.targetRef);
            sendOptions.reply_parameters = { message_id: messageId };
        }
    }
    return { destination, telegramChatId: destination.chatId, directMessage, sendOptions };
}

export function createShell(db: Db, settings: Settings, sandbox: ReturnType<typeof createSandbox>) {
    return async function shell(key: AgentKey, command: string) {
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
    };
}

export function createAgentActions(options: {
    db: Db;
    api: Api;
    settings: Settings;
    typing: TelegramTyping;
    stickers?: Stickers;
    delivery?: ReturnType<typeof createTelegramDelivery>;
    creatorId?: number;
    shell(key: AgentKey, command: string): Promise<string>;
    readPage?: (url: string, options?: LinkReadOptions) => Promise<string>;
}): AgentActions {
    const { db, api, settings, readPage, stickers, creatorId } = options;
    const delivery = options.delivery ?? createTelegramDelivery(db, api);

    return {
        readLink:
            readPage &&
            (async (key, input, signal) => {
                const pending = await pendingEvent(db, key);
                const links = pending ? await requestedLinks(db, pending.request) : [];
                const link = links.find(({ ref }) => ref === input.linkRef);
                if (!link) throw new Error('No such link in the current request');
                return readPage(link.url, {
                    offset: input.offset,
                    maxChars: input.maxChars,
                    chatId: String(key.chatId),
                    signal,
                });
            }),
        async reply(key, input, telemetry, signal) {
            const { destination, telegramChatId, directMessage, sendOptions } =
                await resolveDeliveryTarget(db, settings, key, input);
            const typingDestination = {
                chatId: telegramChatId,
                topicId: sendOptions.message_thread_id ?? 0,
                businessConnectionId: sendOptions.business_connection_id,
            };
            await options.typing.waitForReply(key, typingDestination, input.text, signal);
            signal?.throwIfAborted();
            const deliveredTexts: string[] = [];
            const traceId = telemetry?.propagation?.inject(telemetry)?.traceId;
            const sent = await delivery.sendMarkdown(
                telegramChatId,
                input.text,
                {
                    ...sendOptions,
                    link_preview_options: { is_disabled: !input.linkPreview },
                },
                async (message) => {
                    options.typing.replySent(key, typingDestination);
                    deliveredTexts.push(message.text);
                    traceDeliveredReplies(telemetry, deliveredTexts);
                    await rememberDelivery(db, destination, message, traceId);
                },
            );
            if (directMessage) return 'Sent to the requester in a private chat';
            return `Sent as ${sent.map((message) => messageRef(message.message_id)).join(', ')}`;
        },
        sendCreatorDm:
            creatorId !== undefined
                ? async (key, input, telemetry, signal) => {
                      if (
                          !(await canDirectMessage(db, settings, creatorId)) ||
                          !(await delivery.canSend(creatorId))
                      )
                          throw new Error('The creator cannot receive private messages');
                      const destination = { chatId: creatorId, topicId: 0 };
                      await options.typing.waitForReply(key, destination, input.text, signal);
                      signal?.throwIfAborted();
                      const deliveredTexts: string[] = [];
                      const traceId = telemetry?.propagation?.inject(telemetry)?.traceId;
                      await delivery.sendMarkdown(creatorId, input.text, {}, async (message) => {
                          options.typing.replySent(key, destination);
                          deliveredTexts.push(message.text);
                          traceDeliveredReplies(telemetry, deliveredTexts);
                          await rememberDelivery(db, destination, message, traceId);
                      });
                      return 'Sent to the creator in a private chat';
                  }
                : undefined,
        async sendFile(key, input, telemetry, signal) {
            const { destination, telegramChatId, directMessage, sendOptions } =
                await resolveDeliveryTarget(db, settings, key, input);
            signal?.throwIfAborted();
            const sent = await delivery.sendFile(telegramChatId, input, sendOptions);
            options.typing.stop(key);
            traceDeliveredReplies(telemetry, [`[file: ${input.filename}]`]);
            await rememberDelivery(
                db,
                destination,
                sent,
                telemetry?.propagation?.inject(telemetry)?.traceId,
            );
            if (directMessage) return 'Sent file to the requester in a private chat';
            return `Sent file as ${messageRef(sent.message_id)}`;
        },
        sendSticker:
            stickers &&
            (async (key, input, telemetry, signal) => {
                signal?.throwIfAborted();
                const { destination, telegramChatId, directMessage, sendOptions } =
                    await resolveDeliveryTarget(db, settings, key, { targetRef: input.targetRef });
                const sticker = await stickers.resolve(key.chatId, input.ref);
                signal?.throwIfAborted();
                const traceId = telemetry?.propagation?.inject(telemetry)?.traceId;
                const sent = await delivery.sendSticker(
                    telegramChatId,
                    sticker.fileId,
                    sendOptions,
                    async (message) => {
                        options.typing.stop(key);
                        traceDeliveredReplies(telemetry, [`[sticker: ${sticker.ref}]`]);
                        await rememberDelivery(db, destination, message, traceId);
                        if (!directMessage) {
                            await stickers.recordBotSend(destination.chatId, sticker.fileUniqueId);
                        }
                    },
                );
                if (directMessage) return 'Sent sticker to the requester in a private chat';
                return `Sent sticker ${sticker.ref} as ${messageRef(sent.message_id)}`;
            }),
        async react(key, input) {
            if (isBusinessChatId(key.chatId))
                throw new Error('Reactions are not supported in Telegram Business chats');
            const pending = await pendingEvent(db, key);
            if (
                pending &&
                requestsDirectMessage(pending.trigger ?? pending.event, pending.chatType)
            )
                throw new Error('Do not react in the group to a private reply request');
            const messageId = await resolveVisibleMessage(db, key, input.targetRef);
            const normalizedEmoji = input.emoji.trim().replaceAll('\uFE0F', '');
            await api.setMessageReaction(key.chatId, messageId, [
                { type: 'emoji', emoji: reactionEmoji.parse(normalizedEmoji) },
            ]);
            return 'Reaction sent';
        },
        async leaveChat(key) {
            const pending = await pendingEvent(db, key);
            if (
                pending?.event.kind !== 'message' ||
                (pending.chatType !== 'group' && pending.chatType !== 'supergroup')
            )
                throw new Error('Can only leave the group or supergroup of the current turn');
            await api.leaveChat(key.chatId);
            return 'Left the chat';
        },
        shell(key, input) {
            return options.shell(key, input.command);
        },
        history(key, input) {
            return searchHistory(db, key, input);
        },
    };
}
