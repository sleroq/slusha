import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { fauxCodemodeCall } from '../agent/codemode-fixture';
import { createAgentSessions, PostgresStorage } from '../agent';
import { createDb } from '../db/client';

const [databaseUrl, chatId, topicId, eventId, updateId] = process.argv.slice(2);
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
await sessions.run(
    { chatId: Number(chatId), topicId: Number(topicId) },
    {
        requestId: updateId!,
        eventId: Number(eventId),
        generation: 0,
        model: 'test',
        text: 'original message',
    },
);
