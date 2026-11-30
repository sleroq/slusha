import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client';
import * as schema from '../db/schema';
import { defaultPersonality } from '../agent';
import { supportedLocales } from '../i18n';

export type SettingsScope =
    { scope: 'global' } | { scope: 'chat'; chatId: number } | { scope: 'user'; userId: number };
export type SettingsOptions = {
    models: readonly string[] | (() => readonly string[]);
    defaultModel: string;
    defaultShellEnabled?: boolean;
    defaultWhitelistEnabled?: boolean;
    defaultAllowedChatIds?: readonly string[];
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
    'ai.chatActionsToolDescription': '',
    startMessage: 'Привет! Я Слюша.',
} as const;
export const promptKeys = [
    'ai.prompt',
    'ai.prePrompt',
    'ai.privateChatPromptAddition',
    'ai.groupChatPromptAddition',
    'ai.commentsPromptAddition',
    'ai.hateModePrompt',
    'ai.finalPrompt',
    'ai.chatActionsToolDescription',
    'startMessage',
] as const;
export const optionalPromptKeys = new Set<PromptKey>([
    'ai.prePrompt',
    'ai.privateChatPromptAddition',
    'ai.groupChatPromptAddition',
    'ai.commentsPromptAddition',
    'ai.finalPrompt',
    'ai.chatActionsToolDescription',
]);
export type PromptKey = (typeof promptKeys)[number];
export const globalOnlyConfigKeys = ['whitelistEnabled', 'allowedChatIds'] as const;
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
    ...promptKeys,
    'locale',
    'hateMode',
    'shellEnabled',
    ...chatOnlyConfigKeys,
    ...globalOnlyConfigKeys,
] as const;
export type ConfigKey = (typeof configKeys)[number];
export type SettingValues = {
    'ai.model': string;
    'ai.reasoningLevel': z.infer<typeof reasoningLevelSchema>;
    'ai.characterNamesModel': string;
    'ai.characterNamesReasoningLevel': z.infer<typeof reasoningLevelSchema>;
    'ai.prompt': string;
    'ai.prePrompt': string;
    'ai.privateChatPromptAddition': string;
    'ai.groupChatPromptAddition': string;
    'ai.commentsPromptAddition': string;
    'ai.hateModePrompt': string;
    'ai.finalPrompt': string;
    'ai.chatActionsToolDescription': string;
    startMessage: string;
    locale: (typeof supportedLocales)[number];
    hateMode: boolean;
    shellEnabled: boolean;
    javascriptEnabled: boolean;
    randomReplyProbability: number;
    tendToReplyProbability: number;
    tendToIgnoreProbability: number;
    names: string[];
    tendToReply: string[];
    whitelistEnabled: boolean;
    allowedChatIds: string[];
};
export type SettingOperation =
    | { [K in ConfigKey]: { key: K; value: SettingValues[K] } }[ConfigKey]
    | { key: ConfigKey; reset: true };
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

export function createSettings(db: Db, options: SettingsOptions) {
    function availableModels() {
        return typeof options.models === 'function' ? [...options.models()] : [...options.models];
    }
    if (!availableModels().includes(options.defaultModel))
        throw new Error('Default model is not available');
    const settingSchema = z.object({
        'ai.model': z
            .string()
            .refine((model) => availableModels().includes(model), 'Invalid model'),
        'ai.reasoningLevel': reasoningLevelSchema,
        'ai.characterNamesModel': z
            .string()
            .refine((model) => availableModels().includes(model), 'Invalid model'),
        'ai.characterNamesReasoningLevel': reasoningLevelSchema,
        'ai.prompt': z.string().max(32000),
        'ai.prePrompt': z.string().max(32000),
        'ai.privateChatPromptAddition': z.string().max(32000),
        'ai.groupChatPromptAddition': z.string().max(32000),
        'ai.commentsPromptAddition': z.string().max(32000),
        'ai.hateModePrompt': z.string().max(32000),
        'ai.finalPrompt': z.string().max(32000),
        'ai.chatActionsToolDescription': z.string().max(32000),
        startMessage: z.string().max(32000),
        locale: z.enum(supportedLocales),
        hateMode: z.boolean(),
        shellEnabled: z.boolean(),
        javascriptEnabled: z.boolean(),
        randomReplyProbability: z.number().min(0).max(100),
        tendToReplyProbability: z.number().min(0).max(100),
        tendToIgnoreProbability: z.number().min(0).max(100),
        names: z.array(z.string().trim().min(1).max(256)).max(256),
        tendToReply: z.array(z.string().trim().min(1).max(256)).max(256),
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
    const parsedDefaultAllowedChatIds = settingSchema.shape.allowedChatIds.parse(
        options.defaultAllowedChatIds ?? [],
    );
    const defaults: SettingValues = {
        'ai.model': options.defaultModel,
        'ai.reasoningLevel': 'default',
        'ai.characterNamesModel': options.defaultModel,
        'ai.characterNamesReasoningLevel': 'default',
        ...promptDefaults,
        locale: 'ru',
        hateMode: false,
        shellEnabled: options.defaultShellEnabled ?? true,
        javascriptEnabled: false,
        randomReplyProbability: 1,
        tendToReplyProbability: 50,
        tendToIgnoreProbability: 90,
        names,
        tendToReply: ['лучшая девочка', 'лучший бот'],
        whitelistEnabled: options.defaultWhitelistEnabled ?? parsedDefaultAllowedChatIds.length > 0,
        allowedChatIds: parsedDefaultAllowedChatIds,
    };

    function identity(target: SettingsScope) {
        if (target.scope === 'global') return { scope: 'global', scopeId: 'global' };
        if (target.scope === 'chat') return { scope: 'chat', scopeId: String(target.chatId) };
        return { scope: 'user', scopeId: String(target.userId) };
    }

    async function overrides(target: SettingsScope) {
        const id = identity(target);
        const rows = await db
            .select()
            .from(schema.settings)
            .where(
                and(eq(schema.settings.scope, id.scope), eq(schema.settings.scopeId, id.scopeId)),
            );
        const valid: [ConfigKey, unknown][] = [];
        for (const row of rows) {
            const keyResult = z.enum(configKeys).safeParse(row.key);
            if (!keyResult.success) continue;
            const valueResult = settingSchema.shape[keyResult.data].safeParse(row.value);
            if (!valueResult.success) continue;
            valid.push([keyResult.data, valueResult.data]);
        }
        return settingSchema.partial().parse(Object.fromEntries(valid));
    }

    async function readAll(target: SettingsScope) {
        const [global, own] = await Promise.all([
            target.scope === 'global'
                ? Promise.resolve<Partial<SettingValues>>({})
                : overrides({ scope: 'global' }),
            overrides(target),
        ]);
        const inherited: SettingValues =
            target.scope === 'global' ? defaults : { ...defaults, ...global };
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
        const [global, chat, user] = await Promise.all([
            overrides({ scope: 'global' }),
            overrides({ scope: 'chat', chatId }),
            overrides({ scope: 'user', userId }),
        ]);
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
        if (!enabled && allowed.length === 0) return true;
        return allowed.includes(String(chatId));
    }

    async function setOption<K extends ConfigKey>(
        target: SettingsScope,
        key: K,
        value: SettingValues[K],
    ) {
        if (target.scope !== 'global' && globalOnlyConfigKeySet.has(key))
            throw new Error('Setting is only configurable in global scope');
        if (target.scope === 'user' && key === 'javascriptEnabled')
            throw new Error('JavaScript is a chat setting');
        const validated = settingSchema.shape[key].parse(value);
        const id = identity(target);
        await db
            .insert(schema.settings)
            .values({ ...id, key, value: validated })
            .onConflictDoUpdate({
                target: [schema.settings.scope, schema.settings.scopeId, schema.settings.key],
                set: { value: validated },
            });
    }

    async function resetOption(target: SettingsScope, key: ConfigKey) {
        const id = identity(target);
        await db
            .delete(schema.settings)
            .where(
                and(
                    eq(schema.settings.scope, id.scope),
                    eq(schema.settings.scopeId, id.scopeId),
                    eq(schema.settings.key, key),
                ),
            );
    }

    function parseOperation(
        target: SettingsScope,
        operation: { key: string; value?: unknown; reset?: true },
    ): { ok: true; operation: SettingOperation } | { ok: false; error: string; status: 400 | 403 } {
        const keyResult = z.enum(configKeys).safeParse(operation.key);
        if (!keyResult.success) return { ok: false, error: 'Unknown setting', status: 400 };
        const key = keyResult.data;
        if (target.scope !== 'global' && globalOnlyConfigKeySet.has(key)) {
            return { ok: false, error: 'Forbidden', status: 403 };
        }
        if (target.scope === 'user' && chatOnlyConfigKeySet.has(key)) {
            return { ok: false, error: 'Forbidden', status: 403 };
        }
        if (operation.reset) {
            return { ok: true, operation: { key, reset: true } };
        }
        const parsed = settingSchema.shape[key].safeParse(operation.value);
        if (!parsed.success) {
            const message =
                key === 'ai.model' || key === 'ai.characterNamesModel'
                    ? 'Invalid model'
                    : 'Invalid setting';
            return { ok: false, error: message, status: 400 };
        }
        // SAFETY: parsed.data is validated by settingSchema.shape[key].
        return { ok: true, operation: { key, value: parsed.data } as SettingOperation };
    }

    async function apply(target: SettingsScope, operations: readonly SettingOperation[]) {
        const id = identity(target);
        const validated: SettingOperation[] = [];

        for (const operation of operations) {
            const result = parseOperation(target, operation);
            if (!result.ok) throw new Error(result.error);
            validated.push(result.operation);
        }

        await db.transaction(async (tx) => {
            for (const operation of validated) {
                if ('reset' in operation) {
                    await tx
                        .delete(schema.settings)
                        .where(
                            and(
                                eq(schema.settings.scope, id.scope),
                                eq(schema.settings.scopeId, id.scopeId),
                                eq(schema.settings.key, operation.key),
                            ),
                        );
                } else {
                    await tx
                        .insert(schema.settings)
                        .values({ ...id, key: operation.key, value: operation.value })
                        .onConflictDoUpdate({
                            target: [
                                schema.settings.scope,
                                schema.settings.scopeId,
                                schema.settings.key,
                            ],
                            set: { value: operation.value },
                        });
                }
            }
        });
    }

    return {
        get models() {
            return availableModels();
        },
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
