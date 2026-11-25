import { eq } from 'drizzle-orm';
import { GrammyError, type Api } from 'grammy';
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

    async function sendAll(
        chatId: number,
        text: string,
        options?: Parameters<Api['sendMessage']>[2],
    ) {
        const chunks = splitText(text);
        const sent: Awaited<ReturnType<Api['sendMessage']>>[] = [];
        for (const [index, chunk] of chunks.entries()) {
            let chunkOptions = options;
            if (options && chunks.length > 1) {
                chunkOptions = { ...options };
                if (index > 0) delete chunkOptions.reply_parameters;
                if (index < chunks.length - 1) delete chunkOptions.reply_markup;
            }
            sent.push(await sendOne(chatId, chunk, chunkOptions));
        }
        return sent;
    }

    async function send(chatId: number, text: string, options?: Parameters<Api['sendMessage']>[2]) {
        const sent = await sendAll(chatId, text, options);
        return sent.at(-1)!;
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

    return { send, sendAll, canSend, getChatMember };
}
