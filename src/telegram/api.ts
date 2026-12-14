import AbortController from 'abort-controller';
import { Api, HttpError } from 'grammy';
import type { IngestionApi } from './ingestion';

export function createTelegramApi(botToken: string, apiRoot: string) {
    const api = new Api(botToken, { apiRoot });
    api.config.use(async (call, method, payload, signal) => {
        try {
            return await call(method, payload, signal);
        } catch (error) {
            if (!(error instanceof HttpError)) throw error;
            // grammY retains the raw fetch error even with sensitiveLogs off.
            throw new HttpError(error.message.replaceAll(botToken, '[redacted]'), undefined);
        }
    });
    return api;
}

export function pollingApi(api: Api): IngestionApi {
    return {
        async getUpdates(options, signal) {
            const controller = new AbortController();
            function abort() {
                controller.abort();
            }
            if (signal?.aborted) abort();
            else signal?.addEventListener('abort', abort, { once: true });
            try {
                return await api.getUpdates(options, controller.signal);
            } finally {
                signal?.removeEventListener('abort', abort);
            }
        },
    };
}
