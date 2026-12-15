import type { Message } from 'grammy/types';

export const replyInactivityMs = 10 * 60 * 1000;

const ignore = [
    /^ор+/i,
    /^ору+/i,
    /(ха)+/i,
    /а(пх)+/i,
    /сука+/i,
    /^сук+/i,
    /ло+л/i,
    /еба+ть/i,
    /бля+ть/i,
    /^(не)?пон+/i,
    /хорошо/i,
    /^гуд\b/i,
    /норм.*/i,
    /^ok$/i,
    /кек/i,
    /ок/i,
    /^лан$/i,
    /ладно/i,
    /спс/i,
    /^да$/i,
    /согласен$/i,
    /согласна$/i,
    /^баз/i,
    /реально$/i,
    /\/q.*/i,
];
type ReplySettings = {
    names: string[];
    tendToReply: string[];
    randomReplyProbability: number;
    tendToReplyProbability: number;
    tendToIgnoreProbability: number;
    canDmCreator: boolean;
};

export type ReplyReason = 'private' | 'direct' | 'mention' | 'trigger' | 'keyword' | 'random';

const creatorRelay =
    /^(?:please\s+)?(?:tell|dm|message|notify|report to)\s+(?:your|you['’]re)\s+creator\b/iu;

export function wantsDirectMessage(chatType: string, text: string) {
    // The creator is not the requester. Leave any separate request for a private answer intact.
    const request = text.trim().replace(creatorRelay, '');
    return (
        (chatType === 'group' || chatType === 'supergroup') &&
        (/\b(?:dm|direct[- ]message|private[- ]message|pm) me\b/i.test(request) ||
            /\b(?:in|via|to|over) (?:(?:a|the|my) )?(?:dms?|pms?|direct messages?|private (?:chat|messages?))\b/i.test(
                request,
            ) ||
            /\b(?:reply|send|tell|explain|remind|answer|message)\b[^.!?\n]*\b(?:privately\b|in private\s*(?=$|[.!?,]))/i.test(
                request,
            ) ||
            /(?:^|\s)в (?:лс|личку|личные сообщения)(?![\p{L}\p{N}_])/iu.test(request))
    );
}

const nameRegexCache = new Map<string, RegExp>();

function nameRegex(name: string): RegExp {
    const key = name.toLowerCase();
    const cached = nameRegexCache.get(key);
    if (cached) return cached;
    if (nameRegexCache.size >= 500) nameRegexCache.clear();
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escaped}(?:$|[^\\p{L}\\p{N}_])`, 'u');
    nameRegexCache.set(key, regex);
    return regex;
}

export function replyReason(
    message: Message,
    bot: { id: number; username: string },
    settings: ReplySettings,
    random = Math.random,
): ReplyReason | undefined {
    if (message.chat.type === 'private') return 'private';
    const text = message.text ?? message.caption ?? '';
    const ignored = text.length < 20 && ignore.some((pattern) => pattern.test(text));
    const direct = message.reply_to_message?.from?.id === bot.id;
    if (direct && ignored && random() * 100 < settings.tendToIgnoreProbability) return undefined;
    if (direct) return 'direct';

    const lower = text.toLowerCase();
    const mentioned =
        lower.includes(`@${bot.username.toLowerCase()}`) ||
        settings.names.some((name) => nameRegex(name).test(lower));
    const forwardedBot =
        message.forward_origin?.type === 'user' && message.forward_origin.sender_user.id === bot.id;
    if (mentioned && !forwardedBot) return 'mention';
    if (settings.canDmCreator && creatorRelay.test(text.trim())) return 'trigger';
    if (
        wantsDirectMessage(message.chat.type, text) &&
        /^(?:please\s+)?(?:remind me\b|напомни(?:те)?\s+мне(?!\p{L}))/iu.test(text.trim())
    )
        return 'trigger';
    if (ignored && random() * 100 < settings.tendToIgnoreProbability) return undefined;
    if (
        settings.tendToReply.some((phrase) => lower.includes(phrase.toLowerCase())) &&
        random() * 100 < settings.tendToReplyProbability
    )
        return 'keyword';
    if (random() * 100 < settings.randomReplyProbability) return 'random';
    return undefined;
}
