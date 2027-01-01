import type {
    Api,
    Model,
    ModelThinkingLevel,
    MutableModels,
    Provider,
    StreamOptions,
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
    audio: boolean;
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

type RemoteModel = z.infer<typeof remoteModelSchema>;

// Pi only has one binary block type. Gemini already uses its inline MIME type;
// Go's chat-completions endpoint needs raw base64 and an explicit audio format.
function encodeVoiceParts(payload: Parameters<NonNullable<StreamOptions['onPayload']>>[0]) {
    if (
        !payload ||
        typeof payload !== 'object' ||
        !('messages' in payload) ||
        !Array.isArray(payload.messages)
    )
        return;
    const prefix = 'data:audio/ogg;base64,';
    for (const message of payload.messages) {
        if (message.role !== 'user' || !Array.isArray(message.content)) continue;
        for (const [index, part] of message.content.entries()) {
            if (part.type !== 'image_url') continue;
            const url: string = part.image_url.url;
            if (!url.startsWith(prefix)) continue;
            message.content[index] = {
                type: 'input_audio',
                input_audio: { data: url.slice(prefix.length), format: 'ogg' },
            };
        }
    }
}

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
        (!preferred && 'generate-content' in apis)
    ) {
        return {
            api: 'google-generative-ai',
            baseUrl:
                apis['generate-content']?.base_url ??
                'https://opencode.ai/inference/go/google/v1beta',
        };
    }
    if (preferred === 'chat-completions' || (!preferred && 'chat-completions' in apis)) {
        return {
            api: 'openai-completions',
            baseUrl:
                apis['chat-completions']?.base_url ?? 'https://opencode.ai/inference/go/openai/v1',
        };
    }
    return undefined;
}

function catalogModel(
    entry: RemoteModel,
    images: boolean,
    baseline?: Model<Api>,
): Model<Api> | undefined {
    const target = baseline ?? resolveRemoteApi(entry);
    if (!target) return;
    const { input, output } = entry.cost?.text ?? {};
    const write = input?.cache?.write;
    const cacheWrite = typeof write === 'number' ? write : Object.values(write ?? {})[0];
    const model: Model<Api> = {
        id: entry.id,
        provider: 'opencode-go',
        reasoning: false,
        ...target,
        name: entry.name ?? baseline?.name ?? entry.id,
        input: images ? ['text', 'image'] : ['text'],
        cost: {
            input: input?.price ?? baseline?.cost.input ?? 0,
            output: output?.price ?? baseline?.cost.output ?? 0,
            cacheRead: input?.cache?.read ?? baseline?.cost.cacheRead ?? 0,
            cacheWrite: cacheWrite ?? baseline?.cost.cacheWrite ?? 0,
        },
        contextWindow: entry.limit?.context || (baseline?.contextWindow ?? 128_000),
        maxTokens: entry.limit?.output || (baseline?.maxTokens ?? 32_768),
    };
    applyReasoning(model, entry.capabilities);
    return model;
}

function formatModelLabel(entry: ModelCapabilities): string {
    const label = [entry.id];
    if (entry.images) label.push('🖼');
    if (entry.videos) label.push('🎬');
    if (entry.audio) label.push('🎤');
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
    const baseProvider: Provider = opencodeGoProvider();
    const staticModels = [...baseProvider.getModels()];
    const staticById = new Map<string, Model<Api>>(staticModels.map((model) => [model.id, model]));

    let currentModels: Model<Api>[] = [...staticModels];
    const imageModels = new Set<string>(
        staticModels.filter((model) => model.input.includes('image')).map((model) => model.id),
    );
    const audioModels = new Set<string>();
    let capabilities = new Map<string, ModelCapabilities>(
        staticModels.map((model) => [
            model.id,
            {
                id: model.id,
                name: model.name,
                images: model.input.includes('image'),
                videos: false,
                audio: false,
            },
        ]),
    );

    const dynamicProvider: Provider = {
        ...baseProvider,
        getModels: () => currentModels,
        streamSimple(model, context, options) {
            if (!audioModels.has(model.id))
                return baseProvider.streamSimple(model, context, options);
            // Enable Pi's binary transport only here; the catalog still gates actual photos.
            const transport: Model<Api> = model.input.includes('image')
                ? model
                : { ...model, input: ['text', 'image'] };
            if (model.api !== 'openai-completions')
                return baseProvider.streamSimple(transport, context, options);
            return baseProvider.streamSimple(transport, context, {
                ...options,
                onPayload(payload, target) {
                    encodeVoiceParts(payload);
                    return options?.onPayload?.(payload, target);
                },
            });
        },
    };
    models.setProvider(dynamicProvider);

    let lastFetchedAt = 0;
    let lastFailedAt = 0;
    const failureBackoffMs = Math.min(ttlMs, 30_000);
    let inFlight: Promise<void> | undefined;

    function applyRemote(remote: readonly RemoteModel[]) {
        const nextModels: Model<Api>[] = [];
        const nextCapabilities = new Map<string, ModelCapabilities>();

        for (const entry of remote) {
            if (nextCapabilities.has(entry.id)) continue;
            if (entry.type && entry.type !== 'chat') continue;
            if (entry.capabilities?.tools?.supported === false) continue;

            const images = hasModality(entry.modalities?.input, 'image');
            const model = catalogModel(entry, images, staticById.get(entry.id));
            if (!model) continue;

            const audio =
                (model.api === 'openai-completions' || model.api === 'google-generative-ai') &&
                !!entry.modalities?.input?.some((type) => type === 'audio' || type === 'audio/ogg');
            nextModels.push(model);
            nextCapabilities.set(entry.id, {
                id: entry.id,
                name: model.name,
                images,
                videos: hasModality(entry.modalities?.input, 'video'),
                audio,
                trainsOnRequests: entry.go?.training,
                priceDescription: describeBaseTextPrices(entry.cost),
            });
        }

        if (nextModels.length === 0) return;

        currentModels = nextModels;
        imageModels.clear();
        audioModels.clear();
        capabilities = nextCapabilities;
        for (const info of capabilities.values()) {
            if (info.audio) audioModels.add(info.id);
            if (info.images) imageModels.add(info.id);
        }
    }

    async function refresh(force = false): Promise<void> {
        const now = Date.now();
        if (!force && lastFetchedAt > 0 && now - lastFetchedAt < ttlMs) return;
        if (!force && lastFailedAt > 0 && now - lastFailedAt < failureBackoffMs) return;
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
                const payload = z
                    .object({ data: z.array(z.unknown()) })
                    .parse(await response.json());
                const valid: RemoteModel[] = [];
                for (const item of payload.data) {
                    const parsed = remoteModelSchema.safeParse(item);
                    if (parsed.success) valid.push(parsed.data);
                }
                applyRemote(valid);
                lastFetchedAt = Date.now();
                lastFailedAt = 0;
            } catch (error) {
                lastFailedAt = Date.now();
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

    const readonlyAudioModels: ReadonlySet<string> = audioModels;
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
        audioModels: readonlyAudioModels,
    };
}
