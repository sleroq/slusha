import { and, eq, inArray, or } from 'drizzle-orm';
import { z } from 'zod';
import {
    modelKeys,
    parseSkillSettingKey,
    promptKeys,
    skillSettingKey,
    type ConfigField,
    type SkillSettingKey,
} from '../../shared/config-contract';
import { defaultPersonality } from '../agent';
import { skillLength, skillParts, skillText, type SkillSource } from '../agent/skills';
import type { Db } from '../db/client';
import * as schema from '../db/schema';
import { supportedLocales } from '../i18n';

export type SettingsScope =
    { scope: 'global' } | { scope: 'chat'; chatId: number } | { scope: 'user'; userId: number };
export type SettingsOptions = {
    models: readonly string[] | (() => readonly string[]);
    imageModels?: readonly string[] | (() => readonly string[]);
    defaultModel: string;
    defaultStickerDescriptionModel?: string;
    defaultShellEnabled?: boolean;
    defaultWhitelistEnabled?: boolean;
    defaultAllowedChatIds?: readonly string[];
    bundledSkills?: SkillSource['bundled'];
};
const reasoningLevelSchema = z.enum([
    'default',
    'off',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
]);
export const promptDefaults = {
    'ai.prompt': defaultPersonality,
    'ai.prePrompt': '',
    'ai.privateChatPromptAddition': '',
    'ai.groupChatPromptAddition': '',
    'ai.commentsPromptAddition': '',
    'ai.hateModePrompt': 'Be a playful hater in this chat.',
    'ai.finalPrompt': '',
    startMessage: 'Привет! Я Слюша.',
} as const;
export const optionalPromptKeys = new Set<PromptKey>([
    'ai.prePrompt',
    'ai.privateChatPromptAddition',
    'ai.groupChatPromptAddition',
    'ai.commentsPromptAddition',
    'ai.finalPrompt',
]);
export type PromptKey = (typeof promptKeys)[number];
export const businessInstructionsMaxLength = 4000;
export const maxBusinessReplyDelaySeconds = 600;
export const maxHistoryRebuildEvents = 200;
export const maxRandomReplyProbability = 5;
export const globalOnlyConfigKeys = [
    'ai.contextRotationPercent',
    'ai.historyRebuildEvents',
    'whitelistEnabled',
    'allowedChatIds',
] as const;
const globalOnlyConfigKeySet = new Set<string>(globalOnlyConfigKeys);
export const chatOnlyConfigKeys = [
    'javascriptEnabled',
    'randomReplyProbability',
    'tendToReplyProbability',
    'tendToIgnoreProbability',
    'names',
    'tendToReply',
] as const;
const chatOnlyConfigKeySet = new Set<string>(chatOnlyConfigKeys);
export const configKeys = [
    'ai.model',
    'ai.reasoningLevel',
    'ai.characterNamesModel',
    'ai.characterNamesReasoningLevel',
    'ai.stickerDescriptionModel',
    ...promptKeys,
    'ai.businessInstructions',
    'ai.businessReplyDelaySeconds',
    'locale',
    'hateMode',
    'shellEnabled',
    ...chatOnlyConfigKeys,
    ...globalOnlyConfigKeys,
] as const;
export type ConfigKey = (typeof configKeys)[number];
const personalOnlyConfigErrors = new Map<ConfigKey, string>([
    ['ai.businessInstructions', 'Secretary instructions are a personal setting'],
    ['ai.businessReplyDelaySeconds', 'Takeover delay is a personal setting'],
]);
export type SettingValues = z.infer<ReturnType<typeof createSettingSchema>>;
export type SettingOperation =
    | { [K in ConfigKey]: { key: K; value: SettingValues[K] } }[ConfigKey]
    | { key: ConfigKey; reset: true }
    | { key: SkillSettingKey; value: string }
    | { key: SkillSettingKey; reset: true };
export type ModelOperation = SettingOperation;

const names = [
    'слюша',
    'шлюша',
    'слюща',
    'союша',
    'слюш',
    'slusha',
    'слбша',
    'слюшенция',
    'слюшка',
    'шлюшка',
    'слюшенька',
    'слюшечка',
    'слюшунчик',
    'слюшаня',
];

function createSettingSchema(
    availableModels: () => string[],
    availableImageModels: () => string[],
) {
    const model = z.string().refine((id) => availableModels().includes(id), 'Invalid model');
    const phrases = z.array(z.string().trim().min(1).max(256)).max(256);
    const prompt = z.string().max(32000);

    return z.object({
        'ai.model': model,
        'ai.reasoningLevel': reasoningLevelSchema,
        'ai.characterNamesModel': model,
        'ai.characterNamesReasoningLevel': reasoningLevelSchema,
        'ai.stickerDescriptionModel': z
            .string()
            .refine(
                (model) =>
                    model === ''
                        ? availableImageModels().length === 0
                        : availableImageModels().includes(model),
                'Invalid model',
            ),
        'ai.businessInstructions': z.string().max(businessInstructionsMaxLength).trim(),
        'ai.businessReplyDelaySeconds': z.number().int().min(0).max(maxBusinessReplyDelaySeconds),
        'ai.prompt': prompt,
        'ai.prePrompt': prompt,
        'ai.privateChatPromptAddition': prompt,
        'ai.groupChatPromptAddition': prompt,
        'ai.commentsPromptAddition': prompt,
        'ai.hateModePrompt': prompt,
        'ai.finalPrompt': prompt,
        startMessage: prompt,
        locale: z.enum(supportedLocales),
        hateMode: z.boolean(),
        shellEnabled: z.boolean(),
        javascriptEnabled: z.boolean(),
        randomReplyProbability: z.number().min(0).max(maxRandomReplyProbability),
        tendToReplyProbability: z.number().min(0).max(100),
        tendToIgnoreProbability: z.number().min(0).max(100),
        names: phrases,
        tendToReply: phrases,
        'ai.contextRotationPercent': z.number().int().min(1).max(100),
        'ai.historyRebuildEvents': z.number().int().min(0).max(maxHistoryRebuildEvents),
        whitelistEnabled: z.boolean(),
        allowedChatIds: z
            .array(
                z
                    .string()
                    .trim()
                    .regex(/^-?\d+$/, 'Expected integer chat ID')
                    .refine((value) => {
                        const parsed = Number(value);
                        return Number.isSafeInteger(parsed) && parsed !== 0;
                    }, 'Expected non-zero safe integer chat ID'),
            )
            .max(1000)
            .transform((items) => [...new Set(items)]),
    });
}

export function createSettings(db: Db, options: SettingsOptions) {
    function availableModels() {
        return typeof options.models === 'function' ? [...options.models()] : [...options.models];
    }
    function availableImageModels() {
        if (!options.imageModels) return availableModels();
        return typeof options.imageModels === 'function'
            ? [...options.imageModels()]
            : [...options.imageModels];
    }
    if (!availableModels().includes(options.defaultModel))
        throw new Error('Default model is not available');
    const initialImageModels = availableImageModels();
    const defaultStickerDescriptionModel =
        options.defaultStickerDescriptionModel ??
        (initialImageModels.includes(options.defaultModel)
            ? options.defaultModel
            : (initialImageModels[0] ?? ''));
    if (
        options.defaultStickerDescriptionModel !== undefined &&
        !initialImageModels.includes(options.defaultStickerDescriptionModel)
    )
        throw new Error('Default sticker description model is not available');
    const settingSchema = createSettingSchema(availableModels, availableImageModels);
    const parsedDefaultAllowedChatIds = settingSchema.shape.allowedChatIds.parse(
        options.defaultAllowedChatIds ?? [],
    );
    const defaults: SettingValues = {
        'ai.model': options.defaultModel,
        'ai.reasoningLevel': 'default',
        'ai.characterNamesModel': options.defaultModel,
        'ai.characterNamesReasoningLevel': 'default',
        'ai.stickerDescriptionModel': defaultStickerDescriptionModel,
        ...promptDefaults,
        'ai.businessInstructions': '',
        'ai.businessReplyDelaySeconds': 40,
        locale: 'ru',
        hateMode: false,
        shellEnabled: options.defaultShellEnabled ?? true,
        javascriptEnabled: false,
        randomReplyProbability: 1,
        tendToReplyProbability: 50,
        tendToIgnoreProbability: 90,
        names,
        tendToReply: ['лучшая девочка', 'лучший бот'],
        'ai.contextRotationPercent': 40,
        'ai.historyRebuildEvents': 40,
        whitelistEnabled: options.defaultWhitelistEnabled ?? parsedDefaultAllowedChatIds.length > 0,
        allowedChatIds: parsedDefaultAllowedChatIds,
    };

    const configKeySchema = z.enum(configKeys);
    const bundled = options.bundledSkills ?? [];
    const skillNames = new Set(bundled.map((skill) => skill.name));

    async function readSkillOverrides(keys: readonly SkillSettingKey[]) {
        const overrides = new Map<string, string>();
        if (keys.length === 0) return overrides;
        const rows = await db
            .select({ key: schema.settings.key, value: schema.settings.value })
            .from(schema.settings)
            .where(and(matchesScope({ scope: 'global' }), inArray(schema.settings.key, keys)));
        for (const { key, value } of rows) {
            const field = parseSkillSettingKey(key);
            if (!field) continue;
            const parsed = skillText[field.part].safeParse(value);
            if (parsed.success) overrides.set(key, parsed.data);
        }
        return overrides;
    }

    async function skillFields(): Promise<ConfigField[]> {
        const fields = bundled.flatMap((skill) =>
            skillParts.map((part) => ({
                part,
                key: skillSettingKey(skill.name, part),
                fallback: skill[part],
            })),
        );
        const overrides = await readSkillOverrides(fields.map(({ key }) => key));
        return fields.map(({ key, part, fallback }) => ({
            key,
            kind: 'text',
            value: overrides.get(key) ?? fallback,
            inheritedValue: fallback,
            overridden: overrides.has(key),
            maxLength: skillLength[part],
            multiline: part === 'body',
            writable: true,
        }));
    }

    function identity(target: SettingsScope) {
        if (target.scope === 'global') return { scope: 'global', scopeId: 'global' };
        if (target.scope === 'chat') return { scope: 'chat', scopeId: String(target.chatId) };
        return { scope: 'user', scopeId: String(target.userId) };
    }

    function scopeError(scope: SettingsScope['scope'], key: ConfigKey) {
        if (scope !== 'global' && globalOnlyConfigKeySet.has(key))
            return 'Setting is only configurable in global scope';
        if (scope === 'user' && chatOnlyConfigKeySet.has(key))
            return key === 'javascriptEnabled'
                ? 'JavaScript is a chat setting'
                : 'Setting is only configurable in chat or global scope';
        if (scope !== 'user') return personalOnlyConfigErrors.get(key);
    }

    function parseScopeRows(
        scope: SettingsScope['scope'],
        rows: readonly { key: string; value: unknown }[],
    ): Partial<SettingValues> {
        const result: Partial<SettingValues> = {};
        for (const row of rows) {
            const keyResult = configKeySchema.safeParse(row.key);
            if (!keyResult.success) continue;
            const key = keyResult.data;
            if (scopeError(scope, key)) continue;
            const valueResult = settingSchema.shape[key].safeParse(row.value);
            if (!valueResult.success) continue;
            // SAFETY: valueResult.data was validated by settingSchema.shape[key] for this ConfigKey.
            (result as Record<ConfigKey, SettingValues[ConfigKey] | undefined>)[key] =
                valueResult.data;
        }
        return result;
    }

    function matchesScope(target: SettingsScope) {
        const { scope, scopeId } = identity(target);
        return and(eq(schema.settings.scope, scope), eq(schema.settings.scopeId, scopeId));
    }

    async function loadScopes(...targets: Exclude<SettingsScope, { scope: 'global' }>[]) {
        const rows = await db
            .select({
                scope: schema.settings.scope,
                key: schema.settings.key,
                value: schema.settings.value,
            })
            .from(schema.settings)
            .where(or(matchesScope({ scope: 'global' }), ...targets.map(matchesScope)));
        return (scope: SettingsScope['scope']) =>
            parseScopeRows(
                scope,
                rows.filter((row) => row.scope === scope),
            );
    }

    async function readAll(target: SettingsScope) {
        const global = target.scope === 'global';
        const overrides = global ? await loadScopes() : await loadScopes(target);
        const inherited = global ? defaults : { ...defaults, ...overrides('global') };
        const own = overrides(target.scope);
        const effective: SettingValues = { ...inherited, ...own };
        return {
            get<K extends ConfigKey>(key: K) {
                return {
                    value: effective[key],
                    inheritedValue: inherited[key],
                    overridden: own[key] !== undefined,
                };
            },
        };
    }

    function read(target: SettingsScope): Promise<{
        value: SettingValues['ai.model'];
        inheritedValue: SettingValues['ai.model'];
        overridden: boolean;
    }>;
    function read<K extends ConfigKey>(
        target: SettingsScope,
        key: K,
    ): Promise<{ value: SettingValues[K]; inheritedValue: SettingValues[K]; overridden: boolean }>;
    async function read(target: SettingsScope, key: ConfigKey = 'ai.model') {
        const all = await readAll(target);
        return all.get(key);
    }

    async function resolve(chatId: number, userId: number) {
        const overrides = await loadScopes({ scope: 'chat', chatId }, { scope: 'user', userId });
        const global = overrides('global');
        const chat = overrides('chat');
        const user = overrides('user');
        const values = { ...defaults, ...global, ...chat, ...user };
        const chatShell = chat.shellEnabled ?? global.shellEnabled ?? defaults.shellEnabled;
        values.shellEnabled = chatShell && (user.shellEnabled ?? true);
        values.javascriptEnabled =
            chat.javascriptEnabled ?? global.javascriptEnabled ?? defaults.javascriptEnabled;
        return { ...values, model: values['ai.model'] };
    }

    async function isChatAllowed(chatId: number): Promise<boolean> {
        const global = await readAll({ scope: 'global' });
        const enabled = global.get('whitelistEnabled').value;
        const allowed = global.get('allowedChatIds').value;
        if (!enabled) return true;
        return allowed.includes(String(chatId));
    }

    async function write(
        store: Pick<Db, 'insert' | 'delete'>,
        target: SettingsScope,
        key: SettingOperation['key'],
        value: SettingValues[ConfigKey] | undefined,
    ) {
        if (value === undefined) {
            await store
                .delete(schema.settings)
                .where(and(matchesScope(target), eq(schema.settings.key, key)));
            return;
        }
        await store
            .insert(schema.settings)
            .values({ ...identity(target), key, value })
            .onConflictDoUpdate({
                target: [schema.settings.scope, schema.settings.scopeId, schema.settings.key],
                set: { value },
            });
    }

    async function setOption<K extends ConfigKey>(
        target: SettingsScope,
        key: K,
        value: SettingValues[K],
    ) {
        const error = scopeError(target.scope, key);
        if (error) throw new Error(error);
        await write(db, target, key, settingSchema.shape[key].parse(value));
    }

    function resetOption(target: SettingsScope, key: ConfigKey) {
        return write(db, target, key, undefined);
    }

    function parseOperation(
        target: SettingsScope,
        operation: { key: string; value?: unknown; reset?: true },
    ): { ok: true; operation: SettingOperation } | { ok: false; error: string; status: 400 | 403 } {
        const skill = parseSkillSettingKey(operation.key);
        if (skill) {
            if (target.scope !== 'global') return { ok: false, error: 'Forbidden', status: 403 };
            if (!skillNames.has(skill.name))
                return { ok: false, error: 'Unknown skill', status: 400 };
            const key = skillSettingKey(skill.name, skill.part);
            if (operation.reset) return { ok: true, operation: { key, reset: true } };
            const parsed = skillText[skill.part].safeParse(operation.value);
            if (!parsed.success) {
                const error =
                    skill.part === 'description'
                        ? `Enter a one-line description up to ${skillLength.description} characters.`
                        : `Enter Markdown up to ${skillLength.body} characters.`;
                return { ok: false, error, status: 400 };
            }
            return { ok: true, operation: { key, value: parsed.data } };
        }
        const keyResult = configKeySchema.safeParse(operation.key);
        if (!keyResult.success) return { ok: false, error: 'Unknown setting', status: 400 };
        const key = keyResult.data;
        if (scopeError(target.scope, key)) {
            return { ok: false, error: 'Forbidden', status: 403 };
        }
        if (operation.reset) {
            return { ok: true, operation: { key, reset: true } };
        }
        const parsed = settingSchema.shape[key].safeParse(operation.value);
        if (!parsed.success) {
            const message = modelKeys.some((model) => model === key)
                ? 'Invalid model'
                : 'Invalid setting';
            return { ok: false, error: message, status: 400 };
        }
        // SAFETY: parsed.data is validated by settingSchema.shape[key].
        return { ok: true, operation: { key, value: parsed.data } as SettingOperation };
    }

    async function apply(target: SettingsScope, operations: readonly SettingOperation[]) {
        const validated = operations.map((operation) => {
            const result = parseOperation(target, operation);
            if (!result.ok) throw new Error(result.error);
            return result.operation;
        });
        await db.transaction(async (tx) => {
            for (const operation of validated) {
                await write(
                    tx,
                    target,
                    operation.key,
                    'reset' in operation ? undefined : operation.value,
                );
            }
        });
    }

    return {
        get models() {
            return availableModels();
        },
        get imageModels() {
            return availableImageModels();
        },
        skills: { bundled, readOverrides: readSkillOverrides } satisfies SkillSource,
        skillFields,
        resolve,
        read,
        readAll,
        isChatAllowed,
        parseOperation,
        apply,
        setOption,
        resetOption,
        set: (target: SettingsScope, model: string) =>
            apply(target, [{ key: 'ai.model', value: model }]),
        reset: (target: SettingsScope) => apply(target, [{ key: 'ai.model', reset: true }]),
    };
}

export type Settings = ReturnType<typeof createSettings>;
export { createConfigHandler } from './config-handler';
export type { ConfigHandlerOptions, TelegramApi } from './config-handler';
