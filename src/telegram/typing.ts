import { setTimeout } from 'node:timers/promises';
import AbortController from 'abort-controller';
import type { Api } from 'grammy';
import type { AgentKey } from '../agent';

const refreshMs = 4000;
const typingWordsPerMinute = 120;
// Cap per-message typing delay so multi-message scripts cannot exceed codemode's 30s runtime limit.
const maxTypingDelayMs = 4_000;

type TypingTurn = {
    startedAt: number;
    indicator?: { destination: TypingDestination; stop: () => void };
    lastReply?: { destination: TypingDestination; sentAt: number };
};

export type TelegramTyping = ReturnType<typeof createTelegramTyping>;

export type TypingDestination = AgentKey & { businessConnectionId?: string };

function sameDestination(a: TypingDestination, b: TypingDestination) {
    return (
        a.chatId === b.chatId &&
        a.topicId === b.topicId &&
        a.businessConnectionId === b.businessConnectionId
    );
}

export function createTelegramTyping(api: Api) {
    // Track the source turn, since multiple group turns can type in the same DM.
    const turns = new Map<string, TypingTurn>();

    function turnKey(key: AgentKey) {
        return `${key.chatId}:${key.topicId}`;
    }

    async function whileTyping<T>(
        turn: TypingTurn,
        destination: TypingDestination,
        work: () => Promise<T>,
    ) {
        const options: Parameters<Api['sendChatAction']>[2] = {};
        if (destination.topicId) options.message_thread_id = destination.topicId;
        if (destination.businessConnectionId)
            options.business_connection_id = destination.businessConnectionId;
        const requestOptions = Object.keys(options).length > 0 ? options : undefined;
        let request: AbortController | undefined;
        function refresh() {
            request?.abort();
            request = new AbortController();
            void api
                .sendChatAction(destination.chatId, 'typing', requestOptions, request.signal)
                .catch(() => {});
        }
        const timer = setInterval(refresh, refreshMs);
        timer.unref();
        function stopTyping() {
            clearInterval(timer);
            request?.abort();
            turn.indicator = undefined;
        }
        turn.indicator = { destination, stop: stopTyping };
        try {
            refresh();
            return await work();
        } finally {
            stopTyping();
        }
    }

    return {
        async whileThinking<T>(
            key: AgentKey,
            destination: TypingDestination,
            work: () => Promise<T>,
        ) {
            const id = turnKey(key);
            const turn: TypingTurn = { startedAt: performance.now() };
            turns.set(id, turn);
            try {
                return await whileTyping(turn, destination, work);
            } finally {
                turns.delete(id);
            }
        },
        async waitForReply(
            key: AgentKey,
            destination: TypingDestination,
            text: string,
            signal?: AbortSignal,
        ) {
            signal?.throwIfAborted();
            const turn: TypingTurn = turns.get(turnKey(key)) ?? { startedAt: performance.now() };
            const previous = turn.lastReply;
            const startedAt =
                previous && sameDestination(previous.destination, destination)
                    ? previous.sentAt
                    : turn.startedAt;

            const words = text.match(/\S+/g)?.length ?? 0;
            const typingMs = Math.min(maxTypingDelayMs, (words * 60_000) / typingWordsPerMinute);
            const remainingMs = Math.ceil(typingMs - (performance.now() - startedAt));
            if (remainingMs <= 0) return;

            if (turn.indicator && sameDestination(turn.indicator.destination, destination)) {
                await setTimeout(remainingMs, undefined, { signal });
            } else {
                turn.indicator?.stop();
                await whileTyping(turn, destination, () =>
                    setTimeout(remainingMs, undefined, { signal }),
                );
            }
        },
        replySent(key: AgentKey, destination: TypingDestination) {
            const turn = turns.get(turnKey(key));
            if (!turn) return;
            turn.lastReply = { destination, sentAt: performance.now() };
            turn.indicator?.stop();
        },
        stop(key: AgentKey) {
            turns.get(turnKey(key))?.indicator?.stop();
        },
    };
}
