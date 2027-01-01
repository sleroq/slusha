import { expect, test } from 'bun:test';
import { createModels, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createOpenCodeCatalog } from './models';
import { createTranscriber } from './transcribe';

test('Go receives OGG via the selected audio transport and bills transcription to the requester', async () => {
    const requests: unknown[] = [];
    const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
            const base_url = new URL(request.url).origin;
            if (request.method === 'GET') {
                return Response.json({
                    data: [
                        {
                            id: 'speech',
                            modalities: { input: ['text', 'audio/ogg'] },
                            api: { 'chat-completions': { base_url } },
                        },
                        {
                            id: 'audio-chat',
                            modalities: { input: ['text', 'image/png', 'audio/ogg'] },
                            api: { 'generate-content': { base_url } },
                        },
                        {
                            id: 'wav-only',
                            modalities: { input: ['text', 'audio/wav'] },
                            api: { 'chat-completions': { base_url } },
                        },
                    ],
                });
            }

            requests.push(await request.json());
            const chunk = request.url.includes('streamGenerateContent')
                ? {
                      candidates: [
                          {
                              content: { role: 'model', parts: [{ text: 'Привет' }] },
                              finishReason: 'STOP',
                          },
                      ],
                      usageMetadata: {
                          promptTokenCount: 15,
                          candidatesTokenCount: 2,
                          totalTokenCount: 17,
                      },
                  }
                : {
                      choices: [
                          {
                              index: 0,
                              delta: { role: 'assistant', content: 'Привет' },
                              finish_reason: 'stop',
                          },
                      ],
                      usage: { prompt_tokens: 15, completion_tokens: 2, total_tokens: 17 },
                  };
            return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
                headers: { 'content-type': 'text/event-stream' },
            });
        },
    });

    try {
        const credentials = new InMemoryCredentialStore();
        await credentials.modify('opencode-go', async () => ({ type: 'api_key', key: 'test' }));
        const models = createModels({ credentials });
        const catalog = createOpenCodeCatalog({
            models,
            apiKey: 'test',
            modelsUrl: server.url.href,
        });
        await catalog.refresh();
        const bills: number[][] = [];
        const transcribe = createTranscriber({
            models,
            audioModels: catalog.audioModels,
            budgets: {
                async permits(_, userId) {
                    return userId === 42;
                },
                async recordStandalone(chatId, userId, usage) {
                    bills.push([chatId, userId, usage.input, usage.output]);
                },
            },
        });

        const audio = { mimeType: 'audio/ogg', data: btoa('OggS') };
        const input = { audio, chatId: -123, userId: 42, model: 'speech' };
        expect(await transcribe({ ...input, userId: 43 })).toBeUndefined();
        expect(await transcribe({ ...input, model: 'wav-only' })).toBeUndefined();
        expect(await transcribe(input)).toBe('Привет');
        expect(requests[0]).toMatchObject({
            reasoning_effort: 'none',
            messages: expect.arrayContaining([
                expect.objectContaining({
                    role: 'user',
                    content: expect.arrayContaining([
                        { type: 'input_audio', input_audio: { format: 'ogg', data: audio.data } },
                    ]),
                }),
            ]),
        });
        expect(await transcribe({ ...input, model: 'audio-chat' })).toBe('Привет');
        expect(requests[1]).toMatchObject({
            contents: expect.arrayContaining([
                expect.objectContaining({
                    role: 'user',
                    parts: expect.arrayContaining([{ inlineData: audio }]),
                }),
            ]),
        });
        expect(bills).toEqual([
            [-123, 42, 15, 2],
            [-123, 42, 15, 2],
        ]);
    } finally {
        await server.stop(true);
    }
});
