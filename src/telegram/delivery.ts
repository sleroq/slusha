import { eq } from 'drizzle-orm';
import { GrammyError, InputFile, type Api } from 'grammy';
import type { Message, MessageEntity } from 'grammy/types';
import { renderMarkdown, splitMessage } from 'telegram-md-entities';
import type { Db } from '../db/client';
import { chats } from '../db/schema';
import { normalizeUrl } from '../link-reader/fetch';

export class PermanentTelegramError extends Error {
    constructor(public readonly telegramError: GrammyError) {
        super(telegramError.message, { cause: telegramError });
    }
}

export function telegramThreadOptions(topicId: number, isTopicMessage: boolean) {
    if (!topicId) return {};
    return isTopicMessage
        ? { message_thread_id: topicId }
        : { reply_parameters: { message_id: topicId } };
}

const maxMessageLength = 4096;

function splitText(text: string): string[] {
    if (text.length <= maxMessageLength) return [text];
    const chunks: string[] = [];
    let remaining = text;
    while (remaining.length > maxMessageLength) {
        const slice = remaining.slice(0, maxMessageLength);
        const minSplit = Math.floor(maxMessageLength / 2);
        let splitAt = slice.lastIndexOf('\n');
        if (splitAt < minSplit) splitAt = slice.lastIndexOf(' ');
        if (splitAt < minSplit || remaining.slice(0, splitAt).trim().length === 0) {
            chunks.push(slice);
            remaining = remaining.slice(maxMessageLength);
        } else {
            chunks.push(remaining.slice(0, splitAt));
            remaining = remaining.slice(splitAt + 1);
        }
    }
    if (remaining.length > 0) chunks.push(remaining);
    return chunks;
}

function lostStickerRights(error: GrammyError) {
    const description = error.description.toLowerCase();
    return (
        error.error_code === 400 &&
        (description.includes('not enough rights to send stickers') ||
            description.includes('have no rights to send a sticker') ||
            description.includes("can't send stickers") ||
            description.includes('chat_send_stickers_forbidden'))
    );
}

function invalidStickerFile(error: GrammyError) {
    const description = error.description.toLowerCase();
    return (
        error.error_code === 400 &&
        (description.includes('wrong file identifier') ||
            description.includes('wrong remote file id'))
    );
}

function lostRights(error: GrammyError) {
    const description = error.description.toLowerCase();
    return (
        error.error_code === 403 ||
        (error.error_code === 400 &&
            (description.includes('not enough rights to send text messages') ||
                description.includes('have no rights to send a message') ||
                description.includes('chat_write_forbidden') ||
                description.includes('chat_restricted') ||
                description.includes('need administrator rights in the channel chat')))
    );
}

function invalidEntities(error: GrammyError) {
    const description = error.description.toLowerCase();
    return (
        error.error_code === 400 &&
        (description.includes("can't parse entities") || description.includes('entity_url_invalid'))
    );
}

function permanent(error: GrammyError) {
    const description = error.description.toLowerCase();
    return (
        lostRights(error) ||
        invalidEntities(error) ||
        (error.error_code === 400 &&
            (description.includes('message to be replied not found') ||
                description.includes('chat not found') ||
                description.includes('group chat was deactivated') ||
                description.includes('message is too long') ||
                description.includes('message text is empty') ||
                description.includes('message thread not found') ||
                description.includes('topic_closed') ||
                description.includes('topic closed') ||
                description.includes('chat was upgraded') ||
                description.includes('business_connection_invalid') ||
                description.includes('business_peer_invalid') ||
                description.includes('business_bot_missing_rights') ||
                description.includes('business_messages_forbidden')))
    );
}

export function createTelegramDelivery(db: Db, api: Api) {
    async function failDelivery(
        chatId: number,
        business: string | undefined,
        error: GrammyError,
    ): Promise<never> {
        if (!permanent(error)) throw error;
        if (!business && lostRights(error))
            await db.update(chats).set({ sendBlocked: true }).where(eq(chats.id, chatId));
        throw new PermanentTelegramError(error);
    }

    async function sendOne(
        chatId: number,
        text: string,
        options?: Parameters<Api['sendMessage']>[2],
    ): Promise<Message.TextMessage> {
        try {
            return await api.sendMessage(chatId, text, options);
        } catch (error) {
            if (!(error instanceof GrammyError)) throw error;
            if (!invalidEntities(error) || !options?.entities)
                return failDelivery(chatId, options?.business_connection_id, error);
            const plain = { ...options };
            delete plain.entities;
            return sendOne(chatId, text, plain);
        }
    }

    async function sendChunks(
        chatId: number,
        chunks: { text: string; entities?: MessageEntity[] }[],
        options?: Parameters<Api['sendMessage']>[2],
        onSent?: (message: Message.TextMessage) => Promise<void>,
    ) {
        const sent: Awaited<ReturnType<Api['sendMessage']>>[] = [];
        for (const [index, chunk] of chunks.entries()) {
            const chunkOptions = { ...options };
            if (index > 0) delete chunkOptions.reply_parameters;
            if (index < chunks.length - 1) delete chunkOptions.reply_markup;
            if (chunk.entities?.length) chunkOptions.entities = chunk.entities;
            const message = await sendOne(chatId, chunk.text, chunkOptions);
            await onSent?.(message);
            sent.push(message);
        }
        return sent;
    }

    async function send(chatId: number, text: string, options?: Parameters<Api['sendMessage']>[2]) {
        const sent = await sendChunks(
            chatId,
            splitText(text).map((text) => ({ text })),
            options,
        );
        return sent.at(-1)!;
    }

    async function sendMarkdown(
        chatId: number,
        markdown: string,
        options:
            | Omit<NonNullable<Parameters<Api['sendMessage']>[2]>, 'parse_mode' | 'entities'>
            | undefined,
        onSent: (message: Message.TextMessage) => Promise<void>,
    ) {
        const rendered = renderMarkdown(markdown, { underline: false });
        const chunks = rendered.text.trim()
            ? splitMessage(rendered, { maxLength: maxMessageLength })
            : splitText(markdown).map((text) => ({ text }));
        return sendChunks(chatId, chunks, options, onSent);
    }

    async function sendFile(
        chatId: number,
        file:
            | { filename: string; content: string | Buffer; photo?: boolean; caption?: string }
            | { url: string; photo: true; caption?: string },
        options: Parameters<Api['sendDocument']>[2],
    ) {
        try {
            if ('url' in file) {
                const url = normalizeUrl(file.url);
                return await api.sendPhoto(chatId, url.href, { ...options, caption: file.caption });
            }
            const bytes =
                typeof file.content === 'string' ? Buffer.from(file.content) : file.content;
            if (bytes.length > (file.photo ? 10 : 20) * 1024 * 1024)
                throw new Error('File too large for delivery');
            const document = new InputFile(bytes, file.filename);
            if (file.photo) {
                const png = bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
                const jpeg = bytes.subarray(0, 3).toString('hex') === 'ffd8ff';
                if (!png && !jpeg) throw new Error('Expected PNG or JPEG');
                return await api.sendPhoto(chatId, document, { ...options, caption: file.caption });
            }
            return await api.sendDocument(chatId, document, options);
        } catch (error) {
            if (!(error instanceof GrammyError)) throw error;
            if (
                error.error_code === 400 &&
                /document|photo|image_process_failed|chat_send_docs_forbidden|failed to get http url content|wrong type of the web page content/i.test(
                    error.description,
                )
            )
                throw new Error('Telegram rejected this file');
            return failDelivery(chatId, options?.business_connection_id, error);
        }
    }

    async function sendSticker(
        chatId: number,
        fileId: string,
        options?: Parameters<Api['sendSticker']>[2],
        onSent?: (message: Message.StickerMessage) => Promise<void>,
    ) {
        try {
            const message = await api.sendSticker(chatId, fileId, options);
            await onSent?.(message);
            return message;
        } catch (error) {
            if (!(error instanceof GrammyError)) throw error;
            if (lostStickerRights(error)) throw new Error('Stickers are not allowed in this chat');
            if (invalidStickerFile(error))
                throw new Error('Sticker is no longer available in Telegram');
            return failDelivery(chatId, options?.business_connection_id, error);
        }
    }

    async function canSend(chatId: number) {
        const [chat] = await db
            .select({ sendBlocked: chats.sendBlocked })
            .from(chats)
            .where(eq(chats.id, chatId));
        return !chat?.sendBlocked;
    }

    async function getChatMember(chatId: number, userId: number) {
        try {
            return await api.getChatMember(chatId, userId);
        } catch (error) {
            if (
                error instanceof GrammyError &&
                (error.error_code === 400 || error.error_code === 403)
            )
                throw new PermanentTelegramError(error);
            throw error;
        }
    }

    async function sendPrivateReply(
        message: Message,
        receiverUserId: number,
        text: string,
        parseMode?: 'HTML',
    ) {
        const { id: chatId, type } = message.chat;
        const direct = type === 'private';
        const id = message.ephemeral_message_id;
        if (!direct && id !== undefined && Date.now() - message.date * 1000 >= 15_000) return;

        // Only a one-to-one chat can use a regular message. Never fall back in groups.
        const replyParameters = direct
            ? message.message_id > 0
                ? { message_id: message.message_id }
                : undefined
            : id === undefined
              ? undefined
              : { ephemeral_message_id: id };
        const previewOptions = { link_preview_options: { is_disabled: true } };

        try {
            const sent = await api.sendMessage(chatId, text, {
                // Reply thread IDs are not necessarily topic IDs.
                message_thread_id: message.is_topic_message ? message.message_thread_id : undefined,
                ephemeral_message_parameters: direct
                    ? undefined
                    : { receiver_user_id: receiverUserId },
                reply_parameters: replyParameters,
                protect_content: true,
                parse_mode: parseMode,
                ...previewOptions,
            });
            const ephemeralId = sent.ephemeral_message_id;
            if (!direct && ephemeralId === undefined) return;

            return async (text: string) => {
                try {
                    if (ephemeralId !== undefined)
                        await api.editEphemeralMessageText(
                            chatId,
                            receiverUserId,
                            ephemeralId,
                            text,
                            previewOptions,
                        );
                    else await api.editMessageText(chatId, sent.message_id, text, previewOptions);
                } catch (error) {
                    // Retrying the whole command could send another placeholder.
                    console.warn(
                        'Could not edit a private reply:',
                        error instanceof GrammyError ? error.error_code : 'request failed',
                    );
                }
            };
        } catch (error) {
            if (
                !(error instanceof GrammyError) ||
                (error.error_code !== 400 && error.error_code !== 403)
            )
                throw error;
            console.warn('Telegram rejected a private reply:', error.error_code);
        }
    }

    return {
        send,
        sendMarkdown,
        sendFile,
        sendSticker,
        canSend,
        getChatMember,
        sendPrivateReply,
    };
}
