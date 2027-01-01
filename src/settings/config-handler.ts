import { parse, validate } from '@tma.js/init-data-node/web';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod/mini';
import {
    isAdminOnlySetting,
    modelKeys,
    promptKeys,
    updateConfigSchema,
    type ModelKey,
    type ReasoningKey,
    type ConfigChat,
    type ConfigField,
    type ConfigScope,
    type ConfigResponse,
    type ApiErrorResponse,
} from '../../shared/config-contract';
import { CONFIG_CONTRACT_VERSION } from '../../shared/config-contract-version';
import { readChatUsage } from '../bot/budget';
import type { Db } from '../db/client';
import { chatMembers, chats } from '../db/schema';
import { supportedLocales } from '../i18n';
import {
    businessInstructionsMaxLength,
    maxBusinessReplyDelaySeconds,
    maxHistoryRebuildEvents,
    maxRandomReplyProbability,
    optionalPromptKeys,
    type ConfigKey,
    type SettingOperation,
    type Settings,
    type SettingsScope,
} from './index';

export type TelegramApi = {
    getChatMember(chatId: number, userId: number): Promise<{ status: string; is_member?: boolean }>;
};
type SelectField = Extract<ConfigField, { kind: 'select' }>;
type ConfigPhase = 'models' | 'database' | 'telegram';
type ConfigTiming = {
    scope?: ConfigScope | 'launch';
    measure<T>(phase: ConfigPhase, run: () => PromiseLike<T>): Promise<T>;
};

export type ConfigHandlerOptions = {
    db: Db;
    botToken: string;
    adminIds: readonly number[];
    settings: Settings;
    api: TelegramApi;
    refreshModels?: () => Promise<void>;
    modelDisplay?: () => Pick<SelectField, 'optionLabels' | 'optionDescriptions'>;
    reasoningLevels?: (modelId: string) => readonly string[];
};

function json(body: ConfigResponse | ApiErrorResponse, status = 200) {
    return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}
function error(message: string, status: number, fieldErrors?: Record<string, string>) {
    const body: ApiErrorResponse = { contractVersion: CONFIG_CONTRACT_VERSION, message };
    if (fieldErrors && Object.keys(fieldErrors).length > 0) body.fieldErrors = fieldErrors;
    return json(body, status);
}
function isScope(value: string | null): value is ConfigScope {
    return value === 'personal' || value === 'private' || value === 'group' || value === 'global';
}
const chatInfoSchema = z.object({
    title: z.optional(z.string()),
    first_name: z.optional(z.string()),
    last_name: z.optional(z.string()),
    username: z.optional(z.string()),
});
function title(info: ConfigChatInfo, id: number) {
    if (info.title) return info.title;
    const name = [info.first_name, info.last_name].filter(Boolean).join(' ');
    return name || info.username || String(id);
}
type ConfigChatInfo = z.infer<typeof chatInfoSchema>;

export function createConfigHandler({
    db,
    botToken,
    adminIds,
    settings,
    api,
    refreshModels,
    modelDisplay,
    reasoningLevels,
}: ConfigHandlerOptions) {
    async function handle(request: Request, timing: ConfigTiming): Promise<Response> {
        const [scheme, initData] = request.headers.get('authorization')?.split(' ', 2) ?? [];
        if (scheme !== 'tma' || !initData) return error('Unauthorized', 401);
        let userId: number;
        try {
            await validate(initData, botToken, { expiresIn: 86400 });
            const data = parse(initData);
            if (!data.user || data.auth_date.getTime() > Date.now() + 60_000)
                return error('Unauthorized', 401);
            userId = data.user.id;
        } catch {
            return error('Unauthorized', 401);
        }
        if (request.method !== 'GET' && request.method !== 'PUT')
            return error('Method not allowed', 405);
        let scope: ConfigScope = 'personal';
        let chatId: number | undefined;
        let operations: ReturnType<typeof updateConfigSchema.parse>['operations'] | undefined;
        if (request.method === 'PUT') {
            let body: unknown;
            try {
                body = await request.json();
            } catch {
                return error('Invalid JSON body', 400);
            }
            const result = updateConfigSchema.safeParse(body);
            if (!result.success) return error('Invalid settings request', 400);
            scope = result.data.scope;
            timing.scope = scope;
            chatId = result.data.chatId;
            operations = result.data.operations;
        } else {
            const query = new URL(request.url).searchParams;
            const requested = query.get('scope');
            if (requested !== null && !isScope(requested)) return error('Invalid scope', 400);
            if (isScope(requested)) scope = requested;
            timing.scope = requested === null ? 'launch' : scope;
            const rawId = query.get('chatId');
            if (rawId !== null) {
                chatId = Number(rawId);
                if (!Number.isSafeInteger(chatId) || !/^-?\d+$/.test(rawId))
                    return error('Invalid chat', 400);
            }
        }

        const isAdmin = adminIds.includes(userId);
        if (isAdmin && refreshModels) await timing.measure('models', refreshModels);

        const scopes: ConfigScope[] = ['personal', 'private', 'group'];
        if (isAdmin) scopes.push('global');
        const rows = await timing.measure('database', () =>
            db
                .select({
                    id: chats.id,
                    type: chats.type,
                    info: chats.info,
                    memberId: chatMembers.userId,
                })
                .from(chats)
                .leftJoin(
                    chatMembers,
                    and(eq(chatMembers.chatId, chats.id), eq(chatMembers.userId, userId)),
                )
                .where(isAdmin ? undefined : eq(chatMembers.userId, userId)),
        );
        const available: ConfigChat[] = [];
        for (const row of rows) {
            if (row.type === 'private' && (isAdmin || row.id === userId)) {
                available.push({
                    id: row.id,
                    title: title(z.catch(chatInfoSchema, {}).parse(row.info), row.id),
                    type: 'private',
                    membership: row.id === userId ? 'member' : 'not-member',
                });
            } else if (row.type === 'group' || row.type === 'supergroup') {
                available.push({
                    id: row.id,
                    title: title(z.catch(chatInfoSchema, {}).parse(row.info), row.id),
                    type: 'group',
                    membership: row.memberId === null ? 'unverified' : 'member',
                });
            }
        }
        if (!available.some((chat) => chat.type === 'private' && chat.id === userId)) {
            available.push({
                id: userId,
                title: 'Private chat',
                type: 'private',
                membership: 'member',
            });
        }

        if (isAdmin) {
            const usage = await timing.measure('database', () =>
                readChatUsage(
                    db,
                    available.map((chat) => chat.id),
                ),
            );
            for (const chat of available) {
                chat.usage = usage.get(chat.id) ?? { costUsd: null, lastActiveAt: null };
            }
        }

        let target: SettingsScope;
        let writable = true;
        if (scope === 'global') {
            if (!isAdmin) return error('Forbidden', 403);
            target = { scope: 'global' };
        } else if (scope === 'personal') {
            target = { scope: 'user', userId };
        } else if (scope === 'private') {
            chatId ??= userId;
            writable = chatId === userId;
            if (
                !writable &&
                (!isAdmin ||
                    !available.some((chat) => chat.type === 'private' && chat.id === chatId))
            ) {
                return error('Forbidden', 403);
            }
            target = { scope: 'chat', chatId };
        } else {
            if (chatId === undefined) chatId = available.find((chat) => chat.type === 'group')?.id;
            if (chatId === undefined) {
                if (operations) return error('Chat not available', 403);
                return json({
                    contractVersion: CONFIG_CONTRACT_VERSION,
                    scope,
                    fields: [],
                    scopes,
                    chats: available,
                    isAdmin,
                });
            }
            if (!available.some((chat) => chat.type === 'group' && chat.id === chatId))
                return error('Forbidden', 403);
            if (!isAdmin) {
                const groupId = chatId;
                try {
                    const member = await timing.measure('telegram', () =>
                        api.getChatMember(groupId, userId),
                    );
                    if (member.status !== 'creator' && member.status !== 'administrator')
                        return error('Forbidden', 403);
                } catch {
                    return error('Forbidden', 403);
                }
            }
            target = { scope: 'chat', chatId };
        }

        if (operations) {
            if (!writable) return error('Forbidden', 403);
            const validated: SettingOperation[] = [];
            for (const operation of operations) {
                if (!isAdmin && isAdminOnlySetting(operation.key)) return error('Forbidden', 403);
                const parsed = settings.parseOperation(target, operation);
                if (!parsed.ok) {
                    return error(
                        parsed.error,
                        parsed.status,
                        parsed.status === 400 ? { [operation.key]: parsed.error } : undefined,
                    );
                }
                validated.push(parsed.operation);
            }
            await timing.measure('database', () => settings.apply(target, validated));
        }

        const current = await timing.measure('database', () => settings.readAll(target));
        function field<K extends ConfigKey>(key: K) {
            return { key, ...current.get(key), writable };
        }
        function promptSettings(): ConfigField[] {
            return promptKeys.map((key) => {
                const prompt: Extract<ConfigField, { kind: 'text' }> = {
                    ...field(key),
                    kind: 'text',
                    multiline: true,
                    maxLength: 32000,
                };
                if (optionalPromptKeys.has(key)) prompt.optional = true;
                return prompt;
            });
        }
        function modelSettings(): SelectField[] {
            const models = settings.models;
            const modelOptions = {
                'ai.model': models,
                'ai.characterNamesModel': models,
                'ai.stickerDescriptionModel': settings.imageModels,
                'ai.transcriptionModel': [...settings.audioModels],
            };
            const display = modelDisplay?.();
            const optionsByModel = Object.fromEntries(
                models.map((id) => {
                    const levels = reasoningLevels?.(id) ?? [];
                    return [id, levels.length > 0 ? ['default', ...levels] : []];
                }),
            );

            function displayFor(
                options: readonly string[],
            ): Pick<SelectField, 'optionLabels' | 'optionDescriptions'> {
                if (!display) return {};
                const allowed = new Set(options);
                function pick(record?: Record<string, string>) {
                    if (!record) return undefined;
                    const entries = Object.entries(record).filter(([key]) => allowed.has(key));
                    return entries.length ? Object.fromEntries(entries) : undefined;
                }
                const result: Pick<SelectField, 'optionLabels' | 'optionDescriptions'> = {};
                const optionLabels = pick(display.optionLabels);
                const optionDescriptions = pick(display.optionDescriptions);
                if (optionLabels) result.optionLabels = optionLabels;
                if (optionDescriptions) result.optionDescriptions = optionDescriptions;
                return result;
            }

            function reasoningField(key: ReasoningKey, model: ModelKey): SelectField {
                return {
                    ...field(key),
                    kind: 'select',
                    options: optionsByModel[current.get(model).value] ?? [],
                    optionsByModel,
                    optionLabels: {
                        default: 'Model default',
                        off: 'Off',
                        minimal: 'Minimal',
                        low: 'Low',
                        medium: 'Medium',
                        high: 'High',
                        xhigh: 'Extra high',
                        max: 'Maximum',
                    },
                };
            }

            return [
                ...modelKeys.map((key): SelectField => {
                    const options = modelOptions[key];
                    return {
                        ...field(key),
                        kind: 'select',
                        options,
                        ...displayFor(options),
                    };
                }),
                reasoningField('ai.reasoningLevel', 'ai.model'),
                reasoningField('ai.characterNamesReasoningLevel', 'ai.characterNamesModel'),
            ];
        }
        const fields: ConfigField[] = [];
        if (isAdmin) {
            fields.push(...modelSettings(), { ...field('shellEnabled'), kind: 'boolean' });
            if (scope !== 'personal')
                fields.push({ ...field('javascriptEnabled'), kind: 'boolean' });
            fields.push(...promptSettings());
        }
        if (scope === 'global')
            fields.push(...(await timing.measure('database', settings.skillFields)));
        if (scope === 'personal') {
            fields.push(
                {
                    ...field('ai.businessInstructions'),
                    kind: 'text',
                    multiline: true,
                    optional: true,
                    maxLength: businessInstructionsMaxLength,
                },
                {
                    ...field('ai.businessReplyDelaySeconds'),
                    kind: 'range',
                    min: 0,
                    max: maxBusinessReplyDelaySeconds,
                    step: 1,
                    unit: ' s',
                },
            );
        }
        fields.push(
            { ...field('locale'), kind: 'select', options: [...supportedLocales] },
            { ...field('hateMode'), kind: 'boolean' },
        );
        if (scope !== 'personal') {
            const probability = { kind: 'range', min: 0, max: 100, step: 1, unit: '%' } as const;
            fields.push(
                { ...field('names'), kind: 'string-list' },
                { ...field('tendToReply'), kind: 'string-list' },
                {
                    ...field('randomReplyProbability'),
                    ...probability,
                    max: maxRandomReplyProbability,
                    step: 0.1,
                },
                { ...field('tendToReplyProbability'), ...probability },
                { ...field('tendToIgnoreProbability'), ...probability },
            );
        }
        if (scope === 'global') {
            fields.push(
                {
                    ...field('ai.contextRotationPercent'),
                    kind: 'range',
                    min: 1,
                    max: 100,
                    step: 1,
                    unit: '%',
                },
                {
                    ...field('ai.historyRebuildEvents'),
                    kind: 'number',
                    min: 0,
                    max: maxHistoryRebuildEvents,
                    step: 1,
                },
                { ...field('whitelistEnabled'), kind: 'boolean' },
                { ...field('allowedChatIds'), kind: 'string-list' },
            );
        }

        const response: ConfigResponse = {
            contractVersion: CONFIG_CONTRACT_VERSION,
            scope,
            scopes,
            chats: available,
            isAdmin,
            fields,
        };
        if (scope === 'private' || scope === 'group') response.chatId = chatId;
        return json(response);
    }
    return async (request: Request): Promise<Response> => {
        const started = performance.now();
        const phasesMs: Partial<Record<ConfigPhase, number>> = {};
        const timing: ConfigTiming = {
            async measure<T>(phase: ConfigPhase, run: () => PromiseLike<T>) {
                const start = performance.now();
                try {
                    return await run();
                } finally {
                    phasesMs[phase] = (phasesMs[phase] ?? 0) + (performance.now() - start);
                }
            },
        };
        let response: Response;
        try {
            response = await handle(request, timing);
        } catch {
            response = error('Settings unavailable', 500);
        }
        console.log(
            '/api/config',
            JSON.stringify({
                method:
                    request.method === 'GET' || request.method === 'PUT' ? request.method : 'other',
                scope: timing.scope,
                status: response.status,
                totalMs: performance.now() - started,
                phasesMs,
            }),
        );
        return response;
    };
}
