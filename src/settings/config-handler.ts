import { parse, validate } from '@tma.js/init-data-node/web';
import { eq } from 'drizzle-orm';
import { z } from 'zod/mini';
import {
    isAdminOnlySetting,
    modelKeys,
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
import type { Db } from '../db/client';
import { chatMembers, chats } from '../db/schema';
import { supportedLocales } from '../i18n';
import {
    optionalPromptKeys,
    promptKeys,
    type SettingOperation,
    type Settings,
    type SettingsScope,
} from './index';

export type TelegramApi = {
    getChatMember(chatId: number, userId: number): Promise<{ status: string; is_member?: boolean }>;
};
type SelectField = Extract<ConfigField, { kind: 'select' }>;

export type ConfigHandlerOptions = {
    db: Db;
    botToken: string;
    adminIds: readonly number[];
    settings: Settings;
    api: TelegramApi;
    memberCacheTtlMs?: number;
    refreshModels?: () => Promise<void>;
    modelDisplay?: () => Pick<SelectField, 'optionLabels' | 'optionDescriptions'>;
    reasoningLevels?: (modelId: string) => readonly string[];
};

type ChatMember = Awaited<ReturnType<TelegramApi['getChatMember']>>;

const defaultMemberCacheTtlMs = 30_000;
const memberLookupBatchSize = 8;

function json(body: ConfigResponse | ApiErrorResponse, status = 200) {
    return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}
function error(message: string, status: number) {
    return json({ contractVersion: CONFIG_CONTRACT_VERSION, message }, status);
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
function isMember(member: { status: string; is_member?: boolean }) {
    return (
        member.status === 'creator' ||
        member.status === 'administrator' ||
        member.status === 'member' ||
        (member.status === 'restricted' && member.is_member === true)
    );
}

export function createConfigHandler({
    db,
    botToken,
    adminIds,
    settings,
    api,
    memberCacheTtlMs = defaultMemberCacheTtlMs,
    refreshModels,
    modelDisplay,
    reasoningLevels,
}: ConfigHandlerOptions) {
    const memberCache = new Map<string, { member: ChatMember | null; expiresAt: number }>();

    async function fetchMember(chatId: number, userId: number, bypassCache: boolean) {
        const key = `${chatId}:${userId}`;
        const now = Date.now();
        if (!bypassCache && memberCacheTtlMs > 0) {
            const cached = memberCache.get(key);
            if (cached && cached.expiresAt > now) return cached.member;
        }
        try {
            const member = await api.getChatMember(chatId, userId);
            if (memberCacheTtlMs > 0) {
                if (memberCache.size > 2000) memberCache.clear();
                memberCache.set(key, { member, expiresAt: now + memberCacheTtlMs });
            }
            return member;
        } catch {
            if (memberCacheTtlMs > 0) {
                memberCache.set(key, {
                    member: null,
                    expiresAt: now + Math.min(memberCacheTtlMs, 5_000),
                });
            }
            return null;
        }
    }

    async function handle(request: Request): Promise<Response> {
        const [scheme, initData] = request.headers.get('authorization')?.split(' ', 2) ?? [];
        if (scheme !== 'tma' || !initData) return error('Unauthorized', 401);
        let userId: number;
        try {
            await validate(initData, botToken, { expiresIn: 86400 });
            const data = parse(initData);
            if (!data.user || data.auth_date.getTime() > Date.now())
                return error('Unauthorized', 401);
            userId = data.user.id;
        } catch {
            return error('Unauthorized', 401);
        }
        if (request.method !== 'GET' && request.method !== 'PUT')
            return error('Method not allowed', 405);
        await refreshModels?.();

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
            chatId = result.data.chatId;
            operations = result.data.operations;
        } else {
            const query = new URL(request.url).searchParams;
            const requested = query.get('scope');
            if (requested !== null && !isScope(requested)) return error('Invalid scope', 400);
            if (isScope(requested)) scope = requested;
            const rawId = query.get('chatId');
            if (rawId !== null) {
                chatId = Number(rawId);
                if (!Number.isSafeInteger(chatId) || !/^-?\d+$/.test(rawId))
                    return error('Invalid chat', 400);
            }
        }

        const isAdmin = adminIds.includes(userId);
        const scopes: ConfigScope[] = ['personal', 'private', 'group'];
        if (isAdmin) scopes.push('global');
        const chatColumns = { id: chats.id, type: chats.type, info: chats.info };
        const rows = isAdmin
            ? await db.select(chatColumns).from(chats)
            : await db
                  .select(chatColumns)
                  .from(chatMembers)
                  .innerJoin(chats, eq(chatMembers.chatId, chats.id))
                  .where(eq(chatMembers.userId, userId));
        const available: ConfigChat[] = [];
        const members = new Map<number, ChatMember>();
        const groupRows = rows.filter((row) => row.type === 'group' || row.type === 'supergroup');

        for (const row of rows) {
            if (row.type !== 'private' || (!isAdmin && row.id !== userId)) continue;
            available.push({
                id: row.id,
                title: title(z.catch(chatInfoSchema, {}).parse(row.info), row.id),
                type: 'private',
                membership: row.id === userId ? 'member' : 'not-member',
            });
        }
        for (let i = 0; i < groupRows.length; i += memberLookupBatchSize) {
            const batch = groupRows.slice(i, i + memberLookupBatchSize);
            const results = await Promise.all(
                batch.map(async (row) => {
                    const bypass =
                        request.method === 'PUT' && scope === 'group' && row.id === chatId;
                    const member = await fetchMember(row.id, userId, bypass);
                    return { row, member };
                }),
            );
            for (const { row, member } of results) {
                let membership: ConfigChat['membership'] = 'unverified';
                if (member) membership = isMember(member) ? 'member' : 'not-member';
                if (member && membership === 'member') members.set(row.id, member);
                else if (!isAdmin) continue;
                available.push({
                    id: row.id,
                    title: title(z.catch(chatInfoSchema, {}).parse(row.info), row.id),
                    type: 'group',
                    membership,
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
            const member = members.get(chatId);
            writable = member?.status === 'creator' || member?.status === 'administrator';
            target = { scope: 'chat', chatId };
        }

        if (operations) {
            if (!writable) return error('Forbidden', 403);
            const validated: SettingOperation[] = [];
            for (const operation of operations) {
                if (!isAdmin && isAdminOnlySetting(operation.key)) return error('Forbidden', 403);
                const parsed = settings.parseOperation(target, operation);
                if (!parsed.ok) return error(parsed.error, parsed.status);
                validated.push(parsed.operation);
            }
            await settings.apply(target, validated);
        }

        const current = await settings.readAll(target);
        const prompts: ConfigField[] = promptKeys.map((key) => {
            const field: Extract<ConfigField, { kind: 'text' }> = {
                key,
                kind: 'text',
                multiline: true,
                maxLength: 32000,
                ...current.get(key),
                writable,
            };
            if (optionalPromptKeys.has(key)) field.optional = true;
            return field;
        });
        function modelSettings(): SelectField[] {
            const models = settings.models;
            const display = modelDisplay?.();
            const optionsByModel = Object.fromEntries(
                models.map((id) => {
                    const levels = reasoningLevels?.(id) ?? [];
                    return [id, levels.length > 0 ? ['default', ...levels] : []];
                }),
            );

            function reasoningField(key: ReasoningKey, model: ModelKey): SelectField {
                return {
                    key,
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
                    ...current.get(key),
                    writable,
                };
            }

            return [
                ...modelKeys.map((key): SelectField => ({
                    key,
                    kind: 'select',
                    options: models,
                    ...display,
                    ...current.get(key),
                    writable,
                })),
                reasoningField('ai.reasoningLevel', 'ai.model'),
                reasoningField('ai.characterNamesReasoningLevel', 'ai.characterNamesModel'),
            ];
        }
        const fields: ConfigField[] = [
            ...(isAdmin
                ? [
                      ...modelSettings(),
                      {
                          key: 'shellEnabled',
                          kind: 'boolean' as const,
                          ...current.get('shellEnabled'),
                          writable,
                      },
                  ]
                : []),
            ...prompts,
            {
                key: 'locale',
                kind: 'select',
                options: [...supportedLocales],
                ...current.get('locale'),
                writable,
            },
            {
                key: 'hateMode',
                kind: 'boolean',
                ...current.get('hateMode'),
                writable,
            },
            ...(scope === 'personal'
                ? []
                : ([
                      {
                          key: 'javascriptEnabled',
                          kind: 'boolean',
                          ...current.get('javascriptEnabled'),
                          writable,
                      },
                      {
                          key: 'names',
                          kind: 'string-list',
                          ...current.get('names'),
                          writable,
                      },
                      {
                          key: 'tendToReply',
                          kind: 'string-list',
                          ...current.get('tendToReply'),
                          writable,
                      },
                      {
                          key: 'randomReplyProbability',
                          kind: 'range',
                          min: 0,
                          max: 100,
                          step: 1,
                          unit: '%',
                          ...current.get('randomReplyProbability'),
                          writable,
                      },
                      {
                          key: 'tendToReplyProbability',
                          kind: 'range',
                          min: 0,
                          max: 100,
                          step: 1,
                          unit: '%',
                          ...current.get('tendToReplyProbability'),
                          writable,
                      },
                      {
                          key: 'tendToIgnoreProbability',
                          kind: 'range',
                          min: 0,
                          max: 100,
                          step: 1,
                          unit: '%',
                          ...current.get('tendToIgnoreProbability'),
                          writable,
                      },
                  ] satisfies ConfigField[])),
            ...(scope === 'global'
                ? ([
                      {
                          key: 'whitelistEnabled',
                          kind: 'boolean',
                          ...current.get('whitelistEnabled'),
                          writable,
                      },
                      {
                          key: 'allowedChatIds',
                          kind: 'string-list',
                          ...current.get('allowedChatIds'),
                          writable,
                      },
                  ] satisfies ConfigField[])
                : []),
        ];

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
        try {
            return await handle(request);
        } catch {
            return error('Settings unavailable', 500);
        }
    };
}
