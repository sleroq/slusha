import type { Context, StreamOptions } from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai/models';
import { z } from 'zod';
import { modelReasoningLevels } from '../agent/models';
import type { Budgets } from '../bot/budget';
import type { Settings } from '../settings';
import { stickerPreview } from '../telegram/messages';
import type { createTelegramPreviews } from '../telegram/previews';

const responseSchema = z.object({
    ref: z.string().trim().min(1).max(64),
    description: z.string().trim().min(1).max(300),
});

export type StickerDescriptionTarget = {
    fileUniqueId: string;
    fileId: string;
    thumbnailFileId?: string | null;
    kind: string;
    emoji?: string | null;
    setName?: string | null;
    preferredRef?: string | null;
};

export type StickerDescriptionResult =
    | { status: 'ok'; ref: string; description: string }
    | { status: 'no-model' }
    | { status: 'budget-exhausted' }
    | { status: 'unavailable' };

export type StickerDescriber = (
    target: StickerDescriptionTarget,
    context?: { chatId: number; userId: number },
) => Promise<StickerDescriptionResult>;

export function sanitizeStickerRef(value: string): string {
    const cleaned = value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 32);
    return cleaned.length >= 2 ? cleaned : 'sticker';
}

function clipDescription(text: string, maxChars = 220): string {
    const normalized = text.replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxChars) return normalized;
    const sliced = normalized.slice(0, maxChars);
    const boundary = Math.max(
        sliced.lastIndexOf('; '),
        sliced.lastIndexOf(', '),
        sliced.lastIndexOf(' '),
    );
    return (boundary > maxChars * 0.6 ? sliced.slice(0, boundary) : sliced).replace(
        /[,;:\s]+$/,
        '',
    );
}

function parseDescription(text: string) {
    const trimmed = text.trim();
    const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
    const candidate = fenced ? fenced[1]!.trim() : trimmed;
    let parsed: unknown;
    try {
        parsed = JSON.parse(candidate);
    } catch {
        const start = candidate.indexOf('{');
        const end = candidate.lastIndexOf('}');
        if (start === -1 || end <= start) throw new Error('Invalid sticker description JSON');
        parsed = JSON.parse(candidate.slice(start, end + 1));
    }
    const result = responseSchema.parse(parsed);
    return {
        ref: sanitizeStickerRef(result.ref),
        description: clipDescription(result.description),
    };
}

export function createStickerDescriber({
    models,
    settings,
    previews,
    budgets,
}: {
    models: Models;
    settings: Settings;
    previews: ReturnType<typeof createTelegramPreviews>;
    budgets: Budgets;
}): StickerDescriber {
    return async (target, account = { chatId: 0, userId: 0 }) => {
        const { chatId, userId } = account;
        const modelId =
            chatId !== 0
                ? (await settings.resolve(chatId, userId))['ai.stickerDescriptionModel']
                : (await settings.read({ scope: 'global' }, 'ai.stickerDescriptionModel')).value;
        if (!modelId) return { status: 'no-model' };

        const model = models.getModel('opencode-go', modelId);
        if (!model || !model.input.includes('image')) return { status: 'no-model' };

        if (!(await budgets.permits(chatId, userId))) return { status: 'budget-exhausted' };

        const sources = stickerPreview({
            file_id: target.fileId,
            thumbnail: target.thumbnailFileId ? { file_id: target.thumbnailFileId } : undefined,
            is_animated: target.kind === 'animated',
            is_video: target.kind === 'video',
        });
        const loaded = await previews.load(sources);
        const image = loaded[0]?.image;
        if (!image) return { status: 'unavailable' };

        const hints = [
            target.emoji ? `Telegram emoji: ${target.emoji}` : undefined,
            target.setName ? `Sticker pack: ${target.setName}` : undefined,
            target.preferredRef ? `Preferred ref: ${target.preferredRef}` : undefined,
        ]
            .filter(Boolean)
            .join('\n');

        const context: Context = {
            systemPrompt:
                'Describe this Telegram sticker for a chat bot deciding when to send it. Return only JSON: {"ref":"short_snake_case_slug","description":"..."}. Format description as: "<concise visual, naming the recognizable anime/game/character/meme if clear, plus any text written on the sticker verbatim>; <emotion, vibe, and when to use it>". Example: "Wide-eyed grinning Osaka (Azumanga Daioh) with caption \\"Cry about it\\"; mocking dismissal, teasing someone complaining, or unapologetic sass." Use lowercase ASCII a-z, 0-9, and underscores for ref (2-32 chars). Keep description punchy (1 sentence, under 150 characters), plain text, no newlines.',
            messages: [
                {
                    role: 'user',
                    content: [
                        {
                            type: 'text',
                            text: hints
                                ? `Describe this sticker.\n${hints}`
                                : 'Describe this sticker.',
                        },
                        { type: 'image', ...image },
                    ],
                    timestamp: Date.now(),
                },
            ],
        };
        const options = {
            maxTokens: 5_000,
            cacheRetention: 'none',
            sessionId: `sticker:${target.fileUniqueId}`,
        } satisfies StreamOptions;
        const levels = modelReasoningLevels(model);
        const reasoning = (['medium', 'low'] as const).find((level) => levels.includes(level));
        const result =
            reasoning || levels.includes('off')
                ? await models.completeSimple(model, context, { ...options, reasoning })
                : await models.complete(model, context, options);
        await budgets.recordStandalone(chatId, userId, result.usage);
        if (result.stopReason !== 'stop') {
            const detail = result.errorMessage ? `: ${result.errorMessage}` : '';
            throw new Error(`Sticker description failed (${result.stopReason})${detail}`);
        }
        const text = result.content
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join('');
        const parsed = parseDescription(text);
        return {
            status: 'ok',
            ref: target.preferredRef ? sanitizeStickerRef(target.preferredRef) : parsed.ref,
            description: parsed.description,
        };
    };
}
