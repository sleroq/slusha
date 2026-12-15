import { expect, test } from 'bun:test';
import { HttpError } from 'grammy';
import { createTelegramApi } from './api';

test('Telegram network errors do not expose the bot token when logged', async () => {
    const server = Bun.listen({
        hostname: '127.0.0.1',
        port: 0,
        socket: {
            data(socket) {
                socket.end();
            },
        },
    });
    try {
        const token = '123456789:fake-telegram-bot-token-for-test';
        const api = createTelegramApi(token, `http://127.0.0.1:${server.port}`);
        try {
            await api.getFile('file-id');
        } catch (error) {
            expect(error).toBeInstanceOf(HttpError);
            const logged = Bun.inspect(error);
            expect(logged).toContain("Network request for 'getFile' failed");
            expect(logged).not.toContain(token);
            return;
        }
        throw new Error('Expected the Telegram API request to fail');
    } finally {
        server.stop(true);
    }
});
