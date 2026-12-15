import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { fauxCodemodeCall } from '../agent/codemode-fixture';
import { createAgentSessions, PostgresStorage } from '../agent';
import { createDb } from '../db/client';

const [databaseUrl, chatId, topicId, eventId, updateId, hiddenId, history] = process.argv.slice(2);
const faux = fauxProvider({ provider: 'opencode-go', models: [{ id: 'test' }] });
const models = createModels();
models.setProvider(faux.provider);
faux.setResponses([
    fauxAssistantMessage([fauxCodemodeCall('shell', { command: 'test' })], {
        stopReason: 'toolUse',
    }),
    () => {
        console.log('model-started');
        return new Promise(() => {});
    },
]);
const { sql } = createDb(databaseUrl!);
const storage = await PostgresStorage.open(sql);
const sessions = await createAgentSessions({
    storage,
    models,
    actions: {
        async reply() {},
        async react() {},
        async shell() {
            return 'done';
        },
    },
});
const key = { chatId: Number(chatId), topicId: Number(topicId) };
if (hiddenId && (history === 'visible' || history === 'redacted')) {
    const id = Number(hiddenId);
    await sessions.append(key, { id, generation: 0, text: 'hidden context' });
    if (history === 'redacted') await sessions.redact(key, [id], 'test-privacy');
}
await sessions.run(key, {
    requestId: updateId!,
    eventId: Number(eventId),
    generation: 0,
    model: 'test',
    text: 'original message',
});
