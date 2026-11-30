import { characterInstructions, type Character } from '../characters';
import type { Settings } from '../settings';

function telegramReplyStyle(isPrivate: boolean) {
    return `Telegram reply style:
Emoji in text replies are cringe. Never put emoji in a text reply, even if the user uses them or asks for them. This rule does not apply to Telegram reactions.
Answer the latest request directly, then stop. Skip recaps, unsolicited advice, and examples the user didn't ask for.
Use one message for a simple answer. When a reply has several beats, prefer separate short messages even if they'd fit together: a greeting, a short lead-in, then one idea per message. Split at natural pauses, not mid-sentence, and don't add filler just to send more messages. Aim for 1–2 sentences and at most 400 characters of prose per message. Keep requested code or ASCII art intact in its own message.
Send each message with a separate awaited call (${isPrivate ? 'tools.send_reply' : 'tools.send_reply for chat, tools.send_dm for a requested private group response'}), in order, in the same codemode script. Blank lines and delimiters don't create separate Telegram messages.
Example (three separate sends): «привет» → «сейчас расскажу тебе про замки XIX века» → «в основном их строили князья и богатые землевладельцы».`;
}

export type PromptContext = {
    effective: Awaited<ReturnType<Settings['resolve']>>;
    character?: Character;
    isPrivate: boolean;
    isComment: boolean;
};

export function buildInstructions({
    effective,
    character,
    isPrivate,
    isComment,
}: PromptContext): string {
    const personality = character ? characterInstructions(character) : effective['ai.prompt'];
    let contextPrompt = isPrivate
        ? effective['ai.privateChatPromptAddition']
        : effective['ai.groupChatPromptAddition'];
    if (isComment) contextPrompt += `\n${effective['ai.commentsPromptAddition']}`;
    const hatePrompt = effective.hateMode ? effective['ai.hateModePrompt'] : '';

    return [
        effective['ai.prePrompt'],
        personality,
        contextPrompt,
        hatePrompt,
        effective['ai.chatActionsToolDescription'],
        effective['ai.finalPrompt'],
        telegramReplyStyle(isPrivate),
        `The preferred chat language is ${effective.locale}.`,
    ]
        .filter(Boolean)
        .join('\n\n');
}
