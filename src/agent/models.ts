import type {
    Api,
    Model,
    ModelThinkingLevel,
    MutableModels,
    Provider,
} from '@earendil-works/pi-ai';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { opencodeGoProvider } from '@earendil-works/pi-ai/providers/opencode-go';
import { z } from 'zod';

const defaultModelsUrl = 'https://opencode.ai/inference/go/openai/v1/models';
const defaultTtlMs = 5 * 60 * 1000;
const defaultTimeoutMs = 5_000;

export type ModelCapabilities = {
    id: string;
    name: string;
    images: boolean;
    videos: boolean;
    trainsOnRequests?: boolean;
    priceDescription?: string;
};

export type OpenCodeCatalogOptions = {
    models: MutableModels;
    apiKey: string;
    modelsUrl?: string;
    ttlMs?: number;
    timeoutMs?: number;
    fetch?: typeof globalThis.fetch;
};

const apiEntrySchema = z.object({
    base_url: z.string().optional(),
});

const remoteModelSchema = z.object({
    id: z.string().min(1),
    name: z.string().optional(),
    type: z.string().optional(),
    modalities: z
        .object({
            input: z.array(z.string()).optional(),
        })
        .optional(),
    capabilities: z
        .object({
            tools: z.object({ supported: z.boolean().optional() }).optional(),
            reasoning: z
                .object({
                    supported: z.boolean().optional(),
                    effort: z.array(z.string()).optional(),
                })
                .optional(),
        })
        .optional(),
    limit: z
        .object({
            context: z.number().nonnegative().optional(),
            output: z.number().nonnegative().optional(),
        })
        .optional(),
    cost: z
        .object({
            text: z
                .object({
                    input: z
                        .object({
                            price: z.number().nonnegative().optional(),
                            cache: z
                                .object({
                                    read: z.number().nonnegative().optional(),
                                    write: z
                                        .union([
                                            z.number().nonnegative(),
                                            z.record(z.string(), z.number().nonnegative()),
                                        ])
                                        .optional(),
                                })
                                .optional(),
                        })
                        .optional(),
                    output: z.object({ price: z.number().nonnegative().optional() }).optional(),
                })
                .optional(),
        })
        .optional(),
    go: z.object({ training: z.boolean().optional() }).optional(),
    api: z.record(z.string(), apiEntrySchema).optional(),
    recommended_api: z.string().optional(),
});

const modelsListSchema = z.object({
    data: z.array(remoteModelSchema),
});

type RemoteModel = z.infer<typeof remoteModelSchema>;

const liveReasoningLevels = new WeakMap<Model<Api>, ModelThinkingLevel[]>();

export function modelReasoningLevels(model: Model<Api>): ModelThinkingLevel[] {
    if (!model.reasoning) return [];
    const live = liveReasoningLevels.get(model);
    if (live) return [...live];
    return getSupportedThinkingLevels(model).filter(
        (level) => typeof model.thinkingLevelMap?.[level] === 'string',
    );
}

function applyReasoning(model: Model<Api>, reasoning: RemoteModel['capabilities']) {
    const remote = reasoning?.reasoning;
    model.reasoning = remote?.supported ?? model.reasoning;
    if (remote?.effort) {
        const effort = remote.effort;
        model.thinkingLevelMap = {
            off: effort.includes('none') ? 'none' : model.thinkingLevelMap?.off,
            minimal: effort.includes('minimal') ? 'minimal' : null,
            low: effort.includes('low') ? 'low' : null,
            medium: effort.includes('medium') ? 'medium' : null,
            high: effort.includes('high') ? 'high' : null,
            xhigh: effort.includes('xhigh') ? 'xhigh' : null,
            max: effort.includes('max') ? 'max' : null,
        };
        liveReasoningLevels.set(
            model,
            modelReasoningLevels(model).filter((level) =>
                effort.includes(level === 'off' ? 'none' : level),
            ),
        );
    } else {
        liveReasoningLevels.set(model, []);
    }
}

function hasModality(inputs: readonly string[] | undefined, prefix: 'image' | 'video'): boolean {
    if (!inputs) return false;
    return inputs.some((item) => item === prefix || item.startsWith(`${prefix}/`));
}

function stripTrailingV1(url: string): string {
    return url.replace(/\/v1\/?$/, '');
}

function resolveRemoteApi(entry: RemoteModel): { api: Api; baseUrl: string } | undefined {
    const apis = entry.api ?? {};
    const preferred = entry.recommended_api;

    if (preferred === 'messages' || (!preferred && 'messages' in apis)) {
        const raw = apis.messages?.base_url ?? 'https://opencode.ai/inference/go/anthropic';
        return { api: 'anthropic-messages', baseUrl: stripTrailingV1(raw) };
    }
    if (preferred === 'responses' || (!preferred && 'responses' in apis)) {
        return {
            api: 'openai-responses',
            baseUrl: apis.responses?.base_url ?? 'https://opencode.ai/inference/go/openai/v1',
        };
    }
    if (
        preferred === 'generate-content' ||
        preferred === 'interactions' ||
        'generate-content' in apis
    ) {
        return {
            api: 'google-generative-ai',
            baseUrl:
                apis['generate-content']?.base_url ??
                'https://opencode.ai/inference/go/google/v1beta',
        };
    }
    if (preferred === 'chat-completions' || 'chat-completions' in apis) {
        return {
            api: 'openai-completions',
            baseUrl:
                apis['chat-completions']?.base_url ?? 'https://opencode.ai/inference/go/openai/v1',
        };
    }
    return undefined;
}

function toDynamicModel(entry: RemoteModel, images: boolean): Model<Api> | undefined {
    const target = resolveRemoteApi(entry);
    if (!target) return undefined;
    const input: ('text' | 'image')[] = images ? ['text', 'image'] : ['text'];
    const costInput = entry.cost?.text?.input;
    const costOutput = entry.cost?.text?.output;
    const rawCacheWrite = costInput?.cache?.write;
    const cacheWrite =
        typeof rawCacheWrite === 'number'
            ? rawCacheWrite
            : (Object.values(rawCacheWrite ?? {})[0] ?? 0);

    return {
        id: entry.id,
        name: entry.name ?? entry.id,
        api: target.api,
        provider: 'opencode-go',
        baseUrl: target.baseUrl,
        reasoning: entry.capabilities?.reasoning?.supported ?? false,
        input,
        cost: {
            input: costInput?.price ?? 0,
            output: costOutput?.price ?? 0,
            cacheRead: costInput?.cache?.read ?? 0,
            cacheWrite,
        },
        contextWindow:
            entry.limit?.context && entry.limit.context > 0 ? entry.limit.context : 128_000,
        maxTokens: entry.limit?.output && entry.limit.output > 0 ? entry.limit.output : 32_768,
    };
}

function formatModelLabel(entry: ModelCapabilities): string {
    const label = [entry.id];
    if (entry.images) label.push('🖼');
    if (entry.videos) label.push('🎬');
    if (entry.trainsOnRequests) label.push('— Trains on request data');
    return label.join(' ');
}

function describeBaseTextPrices(cost: RemoteModel['cost']): string | undefined {
    const input = cost?.text?.input?.price;
    const output = cost?.text?.output?.price;
    if (input === undefined && output === undefined) return;
    return `${input === undefined ? '—' : `$${input}`} / ${output === undefined ? '—' : `$${output}`}`;
}

export function createOpenCodeCatalog({
    models,
    apiKey,
    modelsUrl = defaultModelsUrl,
    ttlMs = defaultTtlMs,
    timeoutMs = defaultTimeoutMs,
    fetch: fetchFn = globalThis.fetch,
}: OpenCodeCatalogOptions) {
    const baseProvider = opencodeGoProvider();
    const staticModels = [...baseProvider.getModels()];
    const staticById = new Map<string, Model<Api>>(staticModels.map((model) => [model.id, model]));

    let currentModels: Model<Api>[] = [...staticModels];
    const imageModels = new Set<string>(
        staticModels.filter((model) => model.input.includes('image')).map((model) => model.id),
    );
    const capabilities = new Map<string, ModelCapabilities>(
        staticModels.map((model) => [
            model.id,
            {
                id: model.id,
                name: model.name,
                images: model.input.includes('image'),
                videos: false,
            },
        ]),
    );

    const dynamicProvider: Provider = {
        ...baseProvider,
        getModels: () => currentModels,
    };
    models.setProvider(dynamicProvider);

    let lastFetchedAt = 0;
    let inFlight: Promise<void> | undefined;

    function applyRemote(remote: readonly RemoteModel[]) {
        const nextModels: Model<Api>[] = [];
        const nextCapabilities = new Map<string, ModelCapabilities>();
        const seen = new Set<string>();

        for (const entry of remote) {
            if (seen.has(entry.id)) continue;
            if (entry.type && entry.type !== 'chat') continue;
            if (entry.capabilities?.tools?.supported === false) continue;

            const images = hasModality(entry.modalities?.input, 'image');
            const videos = hasModality(entry.modalities?.input, 'video');
            const input: ('text' | 'image')[] = images ? ['text', 'image'] : ['text'];
            const baseline = staticById.get(entry.id);
            const model = baseline
                ? {
                      ...baseline,
                      name: entry.name ?? baseline.name,
                      input,
                  }
                : toDynamicModel(entry, images);
            if (!model) continue;
            applyReasoning(model, entry.capabilities);

            seen.add(entry.id);
            nextModels.push(model);
            nextCapabilities.set(entry.id, {
                id: entry.id,
                name: model.name,
                images,
                videos,
                trainsOnRequests: entry.go?.training,
                priceDescription: describeBaseTextPrices(entry.cost),
            });
        }

        if (nextModels.length === 0) return;

        currentModels = nextModels;
        imageModels.clear();
        capabilities.clear();
        for (const model of nextModels) {
            if (model.input.includes('image')) imageModels.add(model.id);
        }
        for (const [id, info] of nextCapabilities) {
            capabilities.set(id, info);
        }
    }

    async function refresh(force = false): Promise<void> {
        if (!force && lastFetchedAt > 0 && Date.now() - lastFetchedAt < ttlMs) return;
        if (inFlight) return inFlight;

        inFlight = (async () => {
            try {
                const response = await fetchFn(modelsUrl, {
                    headers: { authorization: `Bearer ${apiKey}` },
                    signal: AbortSignal.timeout(timeoutMs),
                });
                if (!response.ok) {
                    throw new Error(`HTTP ${response.status}`);
                }
                const parsed = modelsListSchema.parse(await response.json());
                applyRemote(parsed.data);
                lastFetchedAt = Date.now();
            } catch (error) {
                console.error(
                    'Could not refresh OpenCode Go models:',
                    error instanceof Error ? error.message : String(error),
                );
            } finally {
                inFlight = undefined;
            }
        })();

        return inFlight;
    }

    function modelIds(): string[] {
        return currentModels.map((model) => model.id);
    }

    function optionDisplay() {
        const labels = new Map<string, string>();
        const descriptions = new Map<string, string>();
        for (const info of capabilities.values()) {
            labels.set(info.id, formatModelLabel(info));
            if (info.priceDescription) descriptions.set(info.id, info.priceDescription);
        }
        return {
            optionLabels: Object.fromEntries(labels),
            optionDescriptions: Object.fromEntries(descriptions),
        };
    }

    const readonlyImageModels: ReadonlySet<string> = imageModels;
    return {
        refresh,
        modelIds,
        reasoningLevels: (modelId: string) => {
            const model = currentModels.find((item) => item.id === modelId);
            return model ? modelReasoningLevels(model) : [];
        },
        optionDisplay,
        imageModels: readonlyImageModels,
    };
}
