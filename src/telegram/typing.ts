import AbortController from 'abort-controller';
import type { Api } from 'grammy';
import type { AgentKey } from '../agent';

const refreshMs = 4000;

export type TelegramTyping = ReturnType<typeof createTelegramTyping>;

export function createTelegramTyping(api: Api) {
    const active = new Map<string, () => void>();

    function stop(key: AgentKey) {
        const id = `${key.chatId}:${key.topicId}`;
        active.get(id)?.();
        active.delete(id);
    }

    return {
        async whileThinking<T>(key: AgentKey, destination: AgentKey, work: () => Promise<T>) {
            const options = destination.topicId
                ? { message_thread_id: destination.topicId }
                : undefined;
            let request: AbortController | undefined;
            function refresh() {
                request?.abort();
                request = new AbortController();
                void api
                    .sendChatAction(destination.chatId, 'typing', options, request.signal)
                    .catch(() => {});
            }
            const timer = setInterval(refresh, refreshMs);
            timer.unref();
            // Track the source turn, since multiple group turns can type in the same DM.
            active.set(`${key.chatId}:${key.topicId}`, () => {
                clearInterval(timer);
                request?.abort();
            });
            try {
                refresh();
                return await work();
            } finally {
                stop(key);
            }
        },
        stop,
    };
}
