import { expect, test } from 'bun:test';
import type { Api } from 'grammy';
import { createTelegramPreviews } from './previews';

async function sample(format: 'mjpeg' | 'mpegts') {
    const process = Bun.spawn(
        [
            'ffmpeg',
            '-v',
            'error',
            '-f',
            'lavfi',
            '-i',
            'color=red:s=64x64:d=1',
            '-frames:v',
            '1',
            '-threads',
            '1',
            '-c:v',
            format === 'mjpeg' ? 'mjpeg' : 'mpeg2video',
            '-f',
            format,
            'pipe:1',
        ],
        { stdout: 'pipe', stderr: 'pipe' },
    );
    const [bytes, error, code] = await Promise.all([
        new Response(process.stdout).arrayBuffer(),
        new Response(process.stderr).text(),
        process.exited,
    ]);
    if (code) throw new Error(error);
    return new Uint8Array(bytes);
}

test('passes through small JPEGs and extracts JPEG video frames', async () => {
    const jpeg = await sample('mjpeg');
    const video = await sample('mpegts');
    const server = Bun.serve({
        port: 0,
        fetch(request) {
            return new Response(request.url.endsWith('/photo') ? jpeg : video);
        },
    });
    try {
        const api = {
            async getFile(id: string) {
                return { file_id: id, file_unique_id: id, file_path: id };
            },
            async getCustomEmojiStickers() {
                return [];
            },
        } satisfies Pick<Api, 'getFile' | 'getCustomEmojiStickers'>;
        const previews = createTelegramPreviews({
            api,
            botToken: 'test',
            telegramApiRoot: server.url.origin,
        });
        const result = await previews.load([
            { kind: 'photo', files: [{ file_id: 'photo', width: 64, height: 64 }] },
            { kind: 'video', files: [{ file_id: 'video' }] },
        ]);
        expect(result).toHaveLength(2);
        expect(result[0]?.image).toEqual({
            data: Buffer.from(jpeg).toString('base64'),
            mimeType: 'image/jpeg',
        });
        expect(result[1]?.image.mimeType).toBe('image/jpeg');
        expect(Buffer.from(result[1]!.image.data, 'base64').subarray(0, 2)).toEqual(
            Buffer.from([0xff, 0xd8]),
        );
    } finally {
        await server.stop();
    }
});
