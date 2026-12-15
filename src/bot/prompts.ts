import { characterInstructions, type Character } from '../characters';
import type { Settings } from '../settings';

function telegramReplyStyle() {
    return `Telegram reply style:
Emoji in text replies are cringe. Never put emoji in a text reply, even if the user uses them or asks for them. This rule does not apply to Telegram reactions or stickers.
Answer the latest request directly, then stop. Skip recaps, unsolicited advice, and examples the user didn't ask for.
Use one message for a simple answer. When a reply has several beats, prefer separate short messages even if they'd fit together: a greeting, a short lead-in, then one idea per message. Split at natural pauses, not mid-sentence, and don't add filler just to send more messages. Aim for 1–2 sentences and at most 400 characters of prose per message. Keep requested code or ASCII art intact in its own message.
Send each message with a separate awaited delivery call, in order, in the same codemode script. Blank lines and delimiters don't create separate Telegram messages.
Example (three separate sends): «привет» → «сейчас расскажу тебе про замки XIX века» → «в основном их строили князья и богатые землевладельцы».`;
}

export type PromptContext = {
    effective: Awaited<ReturnType<Settings['resolve']>>;
    character?: Character;
    isPrivate: boolean;
    isCommentThread: boolean;
    chatContext?: string;
    business?: { owner: string; peer: string };
};

export function buildInstructions({
    effective,
    character,
    isPrivate,
    isCommentThread,
    chatContext,
    business,
}: PromptContext): string {
    const personality = character ? characterInstructions(character) : effective['ai.prompt'];
    const contextPrompt = isPrivate
        ? effective['ai.privateChatPromptAddition']
        : effective['ai.groupChatPromptAddition'];
    const hatePrompt = effective.hateMode ? effective['ai.hateModePrompt'] : '';
    const businessPrompt = business
        ? `Telegram Business chat: you are replying on behalf of ${business.owner} in their private chat with ${business.peer}. Messages from ${business.owner} were sent by the account owner (manually or by you earlier); messages from ${business.peer} are from the person messaging them.`
        : '';

    return [
        effective['ai.prePrompt'],
        personality,
        contextPrompt,
        businessPrompt,
        hatePrompt,
        effective.shellEnabled && effective.javascriptEnabled
            ? "Use `js-exec -c '<code>'` via `tools.shell` when JavaScript is useful for parsing or transforming JSON, processing several files, or testing a script against files in this chat's sandbox. It can read and write sandbox files but has no network access. For calculations or data transformations that don't need files, use codemode directly."
            : '',
        effective['ai.finalPrompt'],
        telegramReplyStyle(),
        isCommentThread && effective['ai.commentsPromptAddition'],
        `The preferred chat language is ${effective.locale}.`,
        chatContext,
        business && effective['ai.businessInstructions']
            ? `Secretary instructions from the account owner:\n${effective['ai.businessInstructions']}`
            : '',
    ]
        .filter(Boolean)
        .join('\n\n');
}
