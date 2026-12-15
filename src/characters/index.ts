import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client';
import { settings } from '../db/schema';

const promptLimit = 32_000;
export const pageSize = 20;
export const generatedNameLimit = 10;
const namesSchema = z.array(z.string().trim().min(1).max(256)).min(1);
const generatedNamesSchema = namesSchema.max(generatedNameLimit);
const characterSchema = z
    .object({
        id: z.number().int().positive(),
        name: z.string().min(1).max(promptLimit),
        description: z.string(),
        personality: z.string(),
        scenario: z.string(),
        systemPrompt: z.string(),
        exampleDialogue: z.string(),
        postHistoryInstructions: z.string().optional(),
        names: namesSchema.optional(),
    })
    .refine(
        (character) =>
            [
                character.name,
                character.description,
                character.personality,
                character.scenario,
                character.systemPrompt,
                character.exampleDialogue,
                character.postHistoryInstructions ?? '',
            ].reduce((length, field) => length + field.length, 0) <= promptLimit,
        'Character exceeds prompt length limit',
    );

const searchSchema = z.object({
    data: z.object({
        nodes: z.array(
            z.object({
                id: z.number().int().positive(),
                name: z.string().min(1),
                fullPath: z.string().min(1),
                description: z.string().nullish(),
                avatar_url: z.string().nullish(),
                topics: z.array(z.string()).nullish(),
                starCount: z.number().nullish(),
            }),
        ),
    }),
});
const cardSchema = z.object({
    name: z.string().min(1),
    description: z.string().nullish(),
    personality: z.union([z.string(), z.array(z.string())]).nullish(),
    scenario: z.string().nullish(),
    system_prompt: z.string().nullish(),
    tavern_personality: z.string().nullish(),
    example_dialogs: z.string().nullish(),
    post_history_instructions: z.string().nullish(),
});
const cardResponseSchema = z.object({
    node: z.object({ id: z.number().int().positive(), definition: cardSchema }),
});

export type Character = z.infer<typeof characterSchema>;

function cardFields(card: z.infer<typeof cardSchema>) {
    const personality = card.personality ?? '';
    return {
        name: card.name,
        // Chub's personality is the card body; description is the public listing.
        description:
            (Array.isArray(personality) ? personality.join('\n') : personality) ||
            card.description ||
            '',
        personality: card.tavern_personality ?? '',
        scenario: card.scenario ?? '',
        systemPrompt: card.system_prompt ?? '',
        exampleDialogue: card.example_dialogs ?? '',
        postHistoryInstructions: card.post_history_instructions ?? '',
    };
}

export function characterInstructions(character: Character) {
    return [
        `Your character is ${character.name}. In the card, {{char}} refers to you and {{user}} refers to the person talking to you.`,
        character.description,
        character.personality,
        character.scenario,
        character.systemPrompt,
        character.exampleDialogue,
        character.postHistoryInstructions,
    ]
        .filter(Boolean)
        .join('\n\n');
}

export function createCharacters({
    db,
    generateNames,
    fetch: request = globalThis.fetch,
}: {
    db: Db;
    generateNames: (character: Character, chatId: number, userId: number) => Promise<unknown>;
    fetch?: (url: URL, init: RequestInit) => Promise<Response>;
}) {
    const cache = new Map<number, Character | undefined>();

    async function json(url: URL) {
        const response = await request(url, {
            headers: { 'User-Agent': 'Slusha/1.0' },
            signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error(`Chub request failed: ${response.status}`);
        }
        return response.json();
    }

    function scope(chatId: number) {
        return and(
            eq(settings.scope, 'chat'),
            eq(settings.scopeId, String(chatId)),
            eq(settings.key, 'character'),
        );
    }

    return {
        async search(query: string, page = 1, excludeNsfw = true) {
            const url = new URL('https://gateway.chub.ai/search');
            let excludedTopics = '';
            if (excludeNsfw) excludedTopics = 'nsfw';
            const params = {
                excludetopics: excludedTopics,
                first: String(pageSize),
                page: String(page),
                namespace: 'characters',
                search: query,
                include_forks: 'true',
                nsfw: String(!excludeNsfw),
                nsfw_only: 'false',
                require_custom_prompt: 'false',
                require_example_dialogues: 'false',
                require_images: 'false',
                require_expressions: 'false',
                nsfl: 'false',
                asc: 'false',
                min_ai_rating: '0',
                min_tokens: '50',
                max_tokens: '100000',
                chub: 'true',
                require_lore: 'false',
                exclude_mine: 'true',
                require_lore_embedded: 'false',
                require_lore_linked: 'false',
                language: '',
                sort: 'default',
                min_tags: '2',
                topics: '',
                inclusive_or: 'false',
                recommended_verified: 'false',
                require_alternate_greetings: 'false',
                count: 'false',
            };
            url.search = new URLSearchParams(params).toString();

            const result = searchSchema.parse(await json(url));
            return result.data.nodes.map(
                ({ id, name, fullPath, description, avatar_url, topics, starCount }) => ({
                    id,
                    name,
                    path: fullPath,
                    description: description ?? '',
                    avatar: avatar_url ?? '',
                    topics: topics ?? [],
                    stars: starCount ?? 0,
                }),
            );
        },
        async select(chatId: number, id: number, userId: number) {
            z.number().int().positive().parse(id);
            const url = new URL(`https://ro.chub.ai/api/characters/${id}?full=true`);
            const { node } = cardResponseSchema.parse(await json(url));
            if (node.id !== id) throw new Error('Chub returned a different character');
            const character = characterSchema.parse({ id, ...cardFields(node.definition) });
            character.names = generatedNamesSchema.parse(
                await generateNames(character, chatId, userId),
            );
            await db
                .insert(settings)
                .values({
                    scope: 'chat',
                    scopeId: String(chatId),
                    key: 'character',
                    value: character,
                })
                .onConflictDoUpdate({
                    target: [settings.scope, settings.scopeId, settings.key],
                    set: { value: character },
                });
            cache.set(chatId, character);
            return character;
        },
        async clear(chatId: number) {
            await db.delete(settings).where(scope(chatId));
            cache.set(chatId, undefined);
        },
        async get(chatId: number) {
            if (cache.has(chatId)) return cache.get(chatId);
            const rows = await db
                .select({ value: settings.value })
                .from(settings)
                .where(scope(chatId));
            const value = rows[0] ? characterSchema.parse(rows[0].value) : undefined;
            if (cache.size >= 2000) cache.clear();
            cache.set(chatId, value);
            return value;
        },
    };
}

export type Characters = ReturnType<typeof createCharacters>;
