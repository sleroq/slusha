import { expect, test } from 'bun:test';
import { clampThinkingLevel, createModels } from '@earendil-works/pi-ai/models';
import { createOpenCodeCatalog, modelReasoningLevels } from './models';

test('refreshes models, media, prices and training flags from OpenCode Go, retaining the last catalog on failure', async () => {
    let status = 200;
    let requests = 0;
    const authHeaders: (string | null)[] = [];
    const payload = {
        object: 'list',
        data: [
            {
                id: 'deepseek-v4.1-flash',
                name: 'DeepSeek V4.1 Flash',
                type: 'chat',
                modalities: { input: ['text', 'image/png', 'image/jpeg', 'audio'] },
                capabilities: { tools: { supported: true }, reasoning: { supported: true } },
                limit: { context: 1_000_000, output: 384_000 },
                cost: { text: { input: { price: 0.15 }, output: { price: 0.6 } } },
                go: { training: false },
                api: {
                    'chat-completions': {
                        base_url: 'https://opencode.ai/inference/go/openai/v1',
                    },
                },
                recommended_api: 'chat-completions',
            },
            {
                id: 'deepseek-v4-pro',
                name: 'DeepSeek V4 Pro',
                type: 'chat',
                modalities: { input: ['text'] },
                capabilities: { tools: { supported: true } },
                api: {
                    'chat-completions': {
                        base_url: 'https://opencode.ai/inference/go/openai/v1',
                    },
                },
                recommended_api: 'chat-completions',
            },
            {
                id: 'brand-new-multimodal',
                name: 'Brand New Multimodal',
                type: 'chat',
                modalities: { input: ['text', 'image/webp', 'video/mp4', 'audio/ogg'] },
                capabilities: { tools: { supported: true }, reasoning: { supported: true } },
                limit: { context: 512_000, output: 64_000 },
                cost: { text: { input: { price: 0, cache: { read: 0.1 } }, output: { price: 4 } } },
                go: { training: true },
                api: {
                    messages: {
                        base_url: 'https://opencode.ai/inference/go/anthropic/v1',
                    },
                },
                recommended_api: 'messages',
            },
            {
                id: 'text-embedding-3-small',
                type: 'embedding',
                modalities: { input: ['text'] },
                capabilities: { tools: { supported: false } },
            },
            {
                id: 'gemini-decision-1',
                api: { 'chat-completions': {} },
                type: 'decision',
                modalities: { input: ['text', 'image/png', 'audio'] },
                capabilities: { tools: { supported: false } },
            },
        ],
    };

    const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request) {
            requests++;
            authHeaders.push(request.headers.get('authorization'));
            if (status !== 200) return new Response('unavailable', { status });
            return Response.json(payload);
        },
    });

    try {
        const models = createModels();
        const catalog = createOpenCodeCatalog({
            models,
            apiKey: 'secret-token',
            modelsUrl: `http://127.0.0.1:${server.port}/v1/models`,
            ttlMs: 60_000,
        });

        const audio = catalog.audioModels;
        await catalog.refresh();
        expect([...audio]).toEqual(['deepseek-v4.1-flash']);
        expect(requests).toBe(1);
        expect(authHeaders).toEqual(['Bearer secret-token']);
        expect(catalog.modelIds()).toEqual([
            'deepseek-v4.1-flash',
            'deepseek-v4-pro',
            'brand-new-multimodal',
        ]);
        expect(catalog.imageModels.has('deepseek-v4.1-flash')).toBe(true);
        expect(catalog.imageModels.has('deepseek-v4-pro')).toBe(false);
        expect(catalog.imageModels.has('brand-new-multimodal')).toBe(true);
        const display = catalog.optionDisplay();
        expect(display).toEqual({
            optionLabels: {
                'deepseek-v4.1-flash': 'deepseek-v4.1-flash 🖼 🎤',
                'deepseek-v4-pro': 'deepseek-v4-pro',
                'brand-new-multimodal': 'brand-new-multimodal 🖼 🎬 — Trains on request data',
            },
            optionDescriptions: {
                'deepseek-v4.1-flash': '$0.15 / $0.6',
                'brand-new-multimodal': '$0 / $4',
            },
        });

        // Newly discovered model is registered on pi-ai Models with normalized Anthropic baseUrl.
        const dynamicModel = models.getModel('opencode-go', 'brand-new-multimodal');
        expect(dynamicModel).toMatchObject({
            id: 'brand-new-multimodal',
            api: 'anthropic-messages',
            baseUrl: 'https://opencode.ai/inference/go/anthropic',
            input: ['text', 'image'],
            contextWindow: 512_000,
            maxTokens: 64_000,
        });

        // Cached within TTL.
        await catalog.refresh();
        expect(requests).toBe(1);

        // Keeps last-known catalog on upstream failure.
        status = 503;
        await catalog.refresh(true);
        expect(requests).toBe(2);
        expect(catalog.optionDisplay()).toEqual(display);
        expect([...audio]).toEqual(['deepseek-v4.1-flash']);
        expect(catalog.modelIds()).toEqual([
            'deepseek-v4.1-flash',
            'deepseek-v4-pro',
            'brand-new-multimodal',
        ]);

        status = 200;
        payload.data = payload.data.filter(({ id }) => id === 'deepseek-v4-pro');
        await catalog.refresh(true);
        expect(audio.size).toBe(0);
    } finally {
        await server.stop(true);
    }
});

test('discovers advertised reasoning efforts and retains them on refresh failure', async () => {
    const models = createModels();
    let data = [
        {
            id: 'deepseek-v4.1-flash',
            capabilities: { reasoning: { supported: true, effort: ['max', 'xhigh', 'high'] } },
        },
        { id: 'hy4', capabilities: { reasoning: { supported: true, effort: ['high', 'low'] } } },
        { id: 'deepseek-v4-pro', capabilities: { reasoning: { supported: true } } },
        {
            id: 'new-model',
            capabilities: {
                reasoning: { supported: true, effort: ['max', 'none', 'minimal', 'medium'] },
            },
            api: { 'chat-completions': {} },
        },
        {
            id: 'disabled',
            capabilities: { reasoning: { supported: false, effort: ['high'] } },
            api: { 'chat-completions': {} },
        },
    ];
    let failed = false;
    const catalog = createOpenCodeCatalog({
        models,
        apiKey: 'secret',
        fetch: Object.assign(
            async () => (failed ? new Response(null, { status: 503 }) : Response.json({ data })),
            { preconnect: fetch.preconnect },
        ),
    });

    expect(catalog.reasoningLevels('deepseek-v4.1-flash')).toEqual(['low', 'high', 'max']);
    expect(catalog.reasoningLevels('minimax-m3')).toEqual([]);
    expect(catalog.reasoningLevels('hy4')).toEqual(['off', 'high']);
    await catalog.refresh();
    expect(catalog.reasoningLevels('deepseek-v4.1-flash')).toEqual(['high', 'xhigh', 'max']);
    expect(catalog.reasoningLevels('hy4')).toEqual(['low', 'high']);
    expect(catalog.reasoningLevels('deepseek-v4-pro')).toEqual([]);
    expect(catalog.reasoningLevels('new-model')).toEqual(['off', 'minimal', 'medium', 'max']);
    expect(catalog.reasoningLevels('disabled')).toEqual([]);
    expect(catalog.reasoningLevels('missing')).toEqual([]);
    const flash = models.getModel('opencode-go', 'deepseek-v4.1-flash')!;
    const hy4 = models.getModel('opencode-go', 'hy4')!;
    const dynamic = models.getModel('opencode-go', 'new-model')!;
    expect(flash.thinkingLevelMap).toEqual({
        off: null,
        minimal: null,
        low: null,
        medium: null,
        high: 'high',
        xhigh: 'xhigh',
        max: 'max',
    });
    expect(hy4.thinkingLevelMap?.off).toBe('none');
    expect(dynamic.thinkingLevelMap?.off).toBe('none');
    expect(modelReasoningLevels(dynamic)).toEqual(catalog.reasoningLevels('new-model'));
    expect(clampThinkingLevel(flash, 'xhigh')).toBe('xhigh');
    expect(clampThinkingLevel(dynamic, 'max')).toBe('max');

    data = [
        {
            id: 'deepseek-v4.1-flash',
            capabilities: { reasoning: { supported: true, effort: ['low'] } },
        },
    ];
    await catalog.refresh(true);
    expect(catalog.reasoningLevels('deepseek-v4.1-flash')).toEqual(['low']);
    failed = true;
    await catalog.refresh(true);
    expect(catalog.reasoningLevels('deepseek-v4.1-flash')).toEqual(['low']);
});
