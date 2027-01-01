import { GrammyError, type Api } from 'grammy';
import { photoEdge, previewEdge, stickerPreview, type PreviewSource } from './messages';

const maxFileBytes = 20 * 1024 * 1024;
const maxPreviews = 10;

async function available<T>(request: Promise<T>) {
    try {
        return await request;
    } catch (error) {
        if (
            !(error instanceof GrammyError) ||
            error.error_code < 400 ||
            error.error_code >= 500 ||
            error.error_code === 429
        )
            throw error;
    }
}

async function imageFrame(bytes: Uint8Array, video: boolean, edge: number) {
    const process = Bun.spawn(
        [
            'ffmpeg',
            '-nostdin',
            '-v',
            'error',
            // The cache makes MP4 files with trailing metadata seekable without opening outside resources.
            '-protocol_whitelist',
            'cache,pipe',
            '-read_ahead_limit',
            '-1',
            '-threads',
            '1',
            '-max_pixels',
            '50000000',
            '-i',
            'cache:pipe:0',
            '-filter_threads',
            '1',
            '-map',
            '0:v:0',
            '-frames:v',
            '1',
            '-vf',
            `scale=w='min(${edge},iw)':h='min(${edge},ih)':force_original_aspect_ratio=decrease${video ? '' : ',format=rgba'}`,
            '-threads',
            '1',
            '-c:v',
            video ? 'mjpeg' : 'png',
            '-f',
            'image2pipe',
            'pipe:1',
        ],
        {
            stdin: bytes,
            stdout: 'pipe',
            stderr: 'ignore',
            signal: AbortSignal.timeout(5000),
        },
    );

    const [data, exitCode] = await Promise.all([
        new Response(process.stdout).arrayBuffer(),
        process.exited,
    ]);
    if (exitCode !== 0 || !data.byteLength) return undefined;
    return {
        data: Buffer.from(data).toString('base64'),
        mimeType: video ? 'image/jpeg' : 'image/png',
    };
}

export function createTelegramPreviews({
    api,
    botToken,
    telegramApiRoot = 'https://api.telegram.org',
}: {
    api: Pick<Api, 'getFile' | 'getCustomEmojiStickers'>;
    botToken: string;
    telegramApiRoot?: string;
}) {
    async function readBoundedBytes(response: Response): Promise<Uint8Array | undefined> {
        if (!response.body) return undefined;
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                total += value.byteLength;
                if (total > maxFileBytes) {
                    await reader.cancel().catch(() => {});
                    return undefined;
                }
                chunks.push(value);
            }
        } finally {
            reader.releaseLock();
        }
        return Buffer.concat(chunks);
    }

    async function downloadBytes(
        source: { file_id: string; file_size?: number },
        signal?: AbortSignal,
    ) {
        if ((source.file_size ?? 0) > maxFileBytes) return undefined;
        const file = await available(api.getFile(source.file_id));
        if (!file?.file_path || (file.file_size ?? 0) > maxFileBytes) return undefined;
        let response: Response;
        try {
            response = await fetch(`${telegramApiRoot}/file/bot${botToken}/${file.file_path}`, {
                redirect: 'error',
                signal: signal
                    ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
                    : AbortSignal.timeout(10_000),
            });
        } catch {
            // Never propagate fetch errors that may embed the bot token URL.
            throw new Error('Could not download Telegram preview');
        }
        if (
            (response.status >= 400 && response.status < 500 && response.status !== 429) ||
            Number(response.headers.get('content-length')) > maxFileBytes
        ) {
            await response.body?.cancel();
            return undefined;
        }
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error(`Could not download Telegram preview (HTTP ${response.status})`);
        }
        return readBoundedBytes(response);
    }

    async function voice(source: { file_id: string; file_size?: number; mime_type?: string }) {
        const mime = source.mime_type?.split(';')[0]?.trim().toLowerCase();
        if (mime && mime !== 'audio/ogg' && mime !== 'application/ogg') return undefined;
        // Both Telegram API and stream errors may include credentials.
        const bytes = await downloadBytes(source).catch(() => undefined);
        if (!bytes || Buffer.from(bytes.subarray(0, 4)).toString() !== 'OggS') return undefined;
        return { mimeType: 'audio/ogg', data: Buffer.from(bytes).toString('base64') };
    }

    async function download(
        source: { file_id: string; width?: number; height?: number },
        kind: PreviewSource['kind'],
    ) {
        const bytes = await downloadBytes(source);
        if (!bytes) return undefined;
        const edge = kind === 'photo' ? photoEdge : previewEdge;
        if (
            bytes[0] === 0xff &&
            bytes[1] === 0xd8 &&
            source.width &&
            source.height &&
            Math.max(source.width, source.height) <= edge
        )
            return { data: Buffer.from(bytes).toString('base64'), mimeType: 'image/jpeg' };
        const video = ['video', 'video note', 'video file', 'video sticker', 'animation'].includes(
            kind,
        );
        return imageFrame(bytes, video, edge);
    }

    async function load(sources: (PreviewSource & { replyTo?: number })[]) {
        const selected = sources.slice(0, maxPreviews);
        const ids = [
            ...new Set(
                selected.flatMap((source) =>
                    'customEmojiId' in source ? [source.customEmojiId] : [],
                ),
            ),
        ];
        const stickers = ids.length ? await available(api.getCustomEmojiStickers(ids)) : undefined;
        const filesByEmoji = new Map(
            stickers?.map((sticker) => [
                sticker.custom_emoji_id,
                stickerPreview(sticker)[0]?.files,
            ]),
        );

        const cache = new Map<string, ReturnType<typeof download>>();
        const previews = await Promise.all(
            selected.map(async (source) => {
                const files =
                    'files' in source ? source.files : filesByEmoji.get(source.customEmojiId);
                for (const file of files ?? []) {
                    if ((file.file_size ?? 0) > maxFileBytes) continue;
                    if (!cache.has(file.file_id))
                        cache.set(file.file_id, download(file, source.kind));
                    const image = await cache.get(file.file_id);
                    if (image) return { kind: source.kind, image, replyTo: source.replyTo };
                }
            }),
        );

        return previews.filter((preview) => preview !== undefined);
    }
    return { load, voice, downloadBytes };
}
