import { expect, test } from 'bun:test';
import {
    createModels,
    fauxAssistantMessage,
    fauxProvider,
    fauxToolCall,
} from '@earendil-works/pi-ai';
import { MemoryStorage } from '@earendil-works/pi-durable';
import { BUSINESS_CHAT_ID_CEILING } from '../bot/business';
import { createAgentSessions } from './index';

test('group model requests keep only the five newest attachments and retain older text', async () => {
    const faux = fauxProvider({
        provider: 'opencode-go',
        models: [
            { id: 'vision', input: ['text', 'image'] },
            { id: 'text-only', input: ['text'] },
        ],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const sessions = await createAgentSessions({
        storage: new MemoryStorage(),
        models,
        supportsAudio: (id) => id === 'vision',
        actions: {
            async reply() {},
            async react() {},
            async shell() {
                return '';
            },
        },
    });
    const images = Array.from({ length: 8 }, (_, index) => ({
        data: btoa(String(index)),
        mimeType: 'image/png',
    }));

    try {
        for (const chatId of [-123, 123, BUSINESS_CHAT_ID_CEILING]) {
            const key = { chatId, topicId: 0 };
            await sessions.append(key, {
                id: 1,
                generation: 0,
                text: 'Oldest caption',
                images: images.slice(0, 2),
            });
            await sessions.append(key, {
                id: 2,
                generation: 0,
                text: 'Recent caption',
                images: images.slice(2, 6),
            });
            const requests: string[][] = [];
            faux.setResponses([
                ({ messages }) => {
                    requests.push(inspect(messages));
                    return fauxAssistantMessage(
                        [
                            fauxToolCall('codemode', {
                                code: 'await tools.shell({command: "check"}); await tools.send_reply({text: "ok"})',
                            }),
                        ],
                        { stopReason: 'toolUse' },
                    );
                },
                ({ messages }) => {
                    requests.push(inspect(messages));
                    return fauxAssistantMessage([]);
                },
            ]);
            const run = await sessions.run(key, {
                eventId: 3,
                generation: 0,
                requestId: 'attachment-limit',
                model: 'vision',
                text: 'Current caption',
                images: images.slice(6),
            });
            expect(run.settlement.status).toBe('done');
            const expected = (chatId === -123 ? images.slice(-5) : images).map(({ data }) => data);
            expect(requests).toEqual([expected, expected]);
            expect(await sessions.shouldRotate(key, 'text-only', 100)).toBe(true);
            expect(await sessions.shouldRotate(key, 'text-only', 100, false)).toBe(false);
            faux.setResponses([
                ({ messages }) => {
                    expect(inspect(messages)).toEqual([]);
                    return fauxAssistantMessage([]);
                },
            ]);
            const textOnly = await sessions.run(key, {
                eventId: 4,
                generation: 0,
                requestId: 'metadata-only',
                model: 'text-only',
                text: 'Follow-up question',
            });
            expect(textOnly.settlement.status).toBe('done');
        }
    } finally {
        await sessions.close();
    }
});

function inspect(messages: import('@earendil-works/pi-ai').TranscriptContext['messages']) {
    const blocks = messages.flatMap((message) =>
        message.role === 'user' && Array.isArray(message.content) ? message.content : [],
    );
    expect(blocks.filter((block) => block.type === 'text').map(({ text }) => text)).toEqual(
        expect.arrayContaining(['Oldest caption', 'Recent caption', 'Current caption']),
    );
    return blocks.filter((block) => block.type === 'image').map(({ data }) => data);
}
