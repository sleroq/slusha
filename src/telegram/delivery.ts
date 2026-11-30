import { eq } from 'drizzle-orm';
import { GrammyError, type Api } from 'grammy';
import type { Message, MessageEntity } from 'grammy/types';
import { renderMarkdown, splitMessage } from 'telegram-md-entities';
import type { Db } from '../db/client';
import { chats } from '../db/schema';

export class PermanentTelegramError extends Error {
    constructor(public readonly telegramError: GrammyError) {
        super(telegramError.message, { cause: telegramError });
    }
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

function lostRights(error: GrammyError) {
    const description = error.description.toLowerCase();
    return (
        error.error_code === 403 ||
        (error.error_code === 400 &&
            (description.includes('not enough rights to send text messages') ||
                description.includes('have no rights to send a message')))
    );
}

function permanent(error: GrammyError) {
    const description = error.description.toLowerCase();
    return (
        lostRights(error) ||
        (error.error_code === 400 &&
            (description.includes('message to be replied not found') ||
                description.includes('chat not found') ||
                description.includes('message is too long') ||
                description.includes('message text is empty') ||
                description.includes('message thread not found') ||
                description.includes('topic_closed') ||
                description.includes('topic closed') ||
                description.includes('chat was upgraded')))
    );
}

export function createTelegramDelivery(db: Db, api: Api) {
    async function sendOne(
        chatId: number,
        text: string,
        options?: Parameters<Api['sendMessage']>[2],
    ) {
        try {
            return await api.sendMessage(chatId, text, options);
        } catch (error) {
            if (!(error instanceof GrammyError) || !permanent(error)) throw error;
            if (lostRights(error))
                await db.update(chats).set({ sendBlocked: true }).where(eq(chats.id, chatId));
            throw new PermanentTelegramError(error);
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

    async function canSend(chatId: number, topicId: number) {
        const [chat] = await db
            .select({ sendBlocked: chats.sendBlocked })
            .from(chats)
            .where(eq(chats.id, chatId));
        if (!chat?.sendBlocked) return true;
        const options: Parameters<Api['sendMessage']>[2] = {};
        if (topicId) options.message_thread_id = topicId;
        let probe: Awaited<ReturnType<Api['sendMessage']>>;
        try {
            probe = await send(chatId, 'Checking rights', options);
        } catch (error) {
            if (error instanceof PermanentTelegramError && lostRights(error.telegramError))
                return false;
            throw error;
        }
        await db.update(chats).set({ sendBlocked: false }).where(eq(chats.id, chatId));
        try {
            await api.deleteMessage(chatId, probe.message_id);
        } catch (error) {
            console.error('Could not delete Telegram rights probe', error);
        }
        return true;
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

    async function sendEphemeralReply(message: Message, receiverUserId: number, text: string) {
        const id = message.ephemeral_message_id;
        if (id !== undefined && Date.now() - message.date * 1000 >= 15_000) return;

        try {
            return await api.sendMessage(message.chat.id, text, {
                // Non-forum replies can have a thread ID, but sendMessage only accepts topic IDs.
                message_thread_id: message.is_topic_message ? message.message_thread_id : undefined,
                ephemeral_message_parameters: { receiver_user_id: receiverUserId },
                reply_parameters: id === undefined ? undefined : { ephemeral_message_id: id },
                protect_content: true,
                link_preview_options: { is_disabled: true },
            });
        } catch (error) {
            if (
                !(error instanceof GrammyError) ||
                (error.error_code !== 400 && error.error_code !== 403)
            )
                throw error;
            // An expired command or a chat without ephemeral send rights has no public fallback.
            console.warn('Telegram rejected an ephemeral reply:', error.error_code);
        }
    }

    async function editEphemeralReply(chatId: number, userId: number, id: number, text: string) {
        try {
            await api.editEphemeralMessageText(chatId, userId, id, text, {
                link_preview_options: { is_disabled: true },
            });
        } catch (error) {
            // Retrying the whole command here could send another placeholder.
            console.warn(
                'Could not edit an ephemeral reply:',
                error instanceof GrammyError ? error.error_code : 'request failed',
            );
        }
    }

    return { send, sendMarkdown, canSend, getChatMember, sendEphemeralReply, editEphemeralReply };
}
