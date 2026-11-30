import { createModels, fauxProvider } from '@earendil-works/pi-ai';
import { createDb } from '../db/client';
import { createAgentSessions, PostgresStorage } from './index';

const faux = fauxProvider({ provider: 'opencode-go', models: [{ id: 'first' }] });
const models = createModels();
models.setProvider(faux.provider);
faux.setResponses([
    () => {
        console.log('model-started');
        return new Promise(() => {});
    },
]);
const { sql } = createDb(process.argv[2]!);
const storage = await PostgresStorage.open(sql);
const sessions = await createAgentSessions({
    storage,
    models,
    actions: {
        async reply() {},
        async react() {},
        async shell() {
            return '';
        },
    },
});
await sessions.run(
    { chatId: -123, topicId: 7 },
    { eventId: 1, generation: 0, requestId: 'old', model: 'first', text: 'old request' },
);
