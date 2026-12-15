import type { AssistantMessage, Context, StreamOptions } from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai/models';
import { z } from 'zod';
import { modelReasoningLevels } from '../agent/models';
import type { Budgets } from '../bot/budget';
import type { Settings } from '../settings';
import { type Character, generatedNameLimit } from './index';

const usageSchema = z.object({
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
    cacheRead: z.number().int().nonnegative(),
    cost: z.object({ total: z.number().nonnegative() }).optional(),
});

function parseNames(text: string): string[] {
    const trimmed = text.trim();
    const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
    const candidate = fenced ? fenced[1]!.trim() : trimmed;
    let parsed: unknown;
    try {
        parsed = JSON.parse(candidate);
    } catch {
        const start = candidate.indexOf('{');
        const end = candidate.lastIndexOf('}');
        if (start === -1 || end <= start) throw new Error('Invalid character names JSON');
        parsed = JSON.parse(candidate.slice(start, end + 1));
    }
    const raw = z.object({ names: z.array(z.string()) }).parse(parsed).names;
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const item of raw) {
        const value = item.trim().slice(0, 256);
        const key = value.toLowerCase();
        if (!value || seen.has(key)) continue;
        seen.add(key);
        normalized.push(value);
        if (normalized.length === generatedNameLimit) break;
    }
    return normalized;
}

export function createNameGenerator({
    models,
    settings,
    budgets,
}: {
    models: Models;
    settings: Settings;
    budgets: Budgets;
}) {
    return async (character: Character, chatId: number, userId: number) => {
        if (!(await budgets.permits(chatId, userId))) throw new Error('Budget exhausted');

        const effective = await settings.resolve(chatId, userId);
        const model = models.getModel('opencode-go', effective['ai.characterNamesModel']);
        if (!model) throw new Error('Character name model unavailable');

        const context: Context = {
            systemPrompt: `Return only JSON: {"names":["name", ...]}. List up to ${generatedNameLimit} natural ways to address the given character in Russian and English. Include the original name, transliterations and common short forms or diminutives. Exclude generic titles and unrelated words.`,
            messages: [
                {
                    role: 'user',
                    content: JSON.stringify({ name: character.name }),
                    timestamp: Date.now(),
                },
            ],
        };
        const options = {
            sessionId: `character-names:${character.id}`,
            // The provider counts reasoning tokens against the completion limit.
            maxTokens: 4096,
            cacheRetention: 'none',
        } satisfies StreamOptions;
        const level = effective['ai.characterNamesReasoningLevel'];
        let result: AssistantMessage;
        try {
            result =
                level !== 'default' && modelReasoningLevels(model).includes(level)
                    ? await models.completeSimple(model, context, {
                          ...options,
                          reasoning: level === 'off' ? undefined : level,
                      })
                    : await models.complete(model, context, options);
        } catch (error) {
            const failure = z.object({ usage: usageSchema }).safeParse(error);
            if (failure.success) await budgets.recordStandalone(chatId, userId, failure.data.usage);
            throw error;
        }

        await budgets.recordStandalone(chatId, userId, usageSchema.parse(result.usage));
        if (result.stopReason !== 'stop')
            throw new Error(`Character name generation failed: ${result.stopReason}`);
        const text = result.content
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join('');
        return parseNames(text);
    };
}
