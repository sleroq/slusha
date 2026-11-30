import { z } from 'zod';

const file = z.object({ file_id: z.string(), file_size: z.number().optional() });
const photo = file.extend({ width: z.number().optional(), height: z.number().optional() });
const photos = z.array(photo);
const mediaFile = file.extend({ thumbnail: photo.optional() });
const video = mediaFile.extend({ cover: photos.optional() });
const livePhoto = file.extend({ photo: photos.optional() });
const sticker = mediaFile.extend({
    is_animated: z.boolean().optional(),
    is_video: z.boolean().optional(),
});

export const previewFields = z.object({
    text: z.string().optional(),
    caption: z.string().optional(),
    entities: z
        .array(
            z.object({
                type: z.string(),
                offset: z.number(),
                length: z.number(),
                custom_emoji_id: z.string().optional(),
            }),
        )
        .optional(),
    photo: photos.optional(),
    document: mediaFile
        .extend({
            mime_type: z.string().optional(),
            file_name: z.string().optional(),
        })
        .optional(),
    sticker: sticker.optional(),
    animation: mediaFile.optional(),
    video: video.optional(),
    video_note: mediaFile.optional(),
    audio: mediaFile.optional(),
    live_photo: livePhoto.optional(),
    paid_media: z
        .object({
            paid_media: z.array(
                z.discriminatedUnion('type', [
                    z.object({ type: z.literal('preview') }),
                    z.object({ type: z.literal('photo'), photo: photos }),
                    z.object({ type: z.literal('video'), video }),
                    z.object({ type: z.literal('live_photo'), live_photo: livePhoto }),
                ]),
            ),
        })
        .optional(),
});

type MediaMessage = z.infer<typeof previewFields>;
type MediaFile = z.infer<typeof file>;
type PreviewKind =
    | 'photo'
    | 'sticker'
    | 'animated sticker'
    | 'video sticker'
    | 'animation'
    | 'video'
    | 'video note'
    | 'live photo'
    | 'audio artwork'
    | 'image file'
    | 'video file'
    | 'document thumbnail';
export type PreviewSource =
    { kind: PreviewKind; files: MediaFile[] } | { kind: 'custom emoji'; customEmojiId: string };

export const previewEdge = 768;

function photoPreview(sizes: z.infer<typeof photos> | undefined) {
    return (
        sizes?.findLast(({ width, height }) => Math.max(width ?? 0, height ?? 0) <= previewEdge) ??
        sizes?.[0]
    );
}

function files(kind: PreviewKind, ...candidates: (MediaFile | undefined)[]) {
    const available = candidates.filter((candidate) => candidate !== undefined);
    return available.length ? [{ kind, files: available }] : [];
}

function documentKind(document: NonNullable<MediaMessage['document']>) {
    const mime = document.mime_type?.toLowerCase();
    const extension = !mime || mime === 'application/octet-stream' ? document.file_name : undefined;
    if (
        /^image\/(?:jpeg|png|webp|gif|avif|heic|heif|bmp|tiff|x-png|x-ms-bmp)$/.test(mime ?? '') ||
        /\.(?:jpe?g|png|webp|gif|avif|heic|heif|bmp|tiff?)$/i.test(extension ?? '')
    )
        return 'image';
    if (
        /^video\/(?:mp4|webm|quicktime|x-matroska)$/.test(mime ?? '') ||
        /\.(?:mp4|webm|mov|mkv)$/i.test(extension ?? '')
    )
        return 'video';
    return undefined;
}

export function isImageMessage(message: MediaMessage) {
    return Boolean(
        message.photo?.length || (message.document && documentKind(message.document) === 'image'),
    );
}

export function stickerPreview(media: z.infer<typeof sticker>) {
    const kind = media.is_animated
        ? 'animated sticker'
        : media.is_video
          ? 'video sticker'
          : 'sticker';
    return files(kind, media.thumbnail, media.is_animated ? undefined : media);
}

function customEmojiPreviews(message: MediaMessage): PreviewSource[] {
    const { text, entities } = message;
    if (!text || !entities?.length) return [];
    const previews: PreviewSource[] = [];
    let end = 0;
    // Bot API entity offsets and JS string offsets are both UTF-16 code units.
    for (const entity of entities
        .filter((item) => item.type === 'custom_emoji')
        .sort((a, b) => a.offset - b.offset)) {
        if (
            !entity.custom_emoji_id ||
            entity.offset < end ||
            entity.length <= 0 ||
            text.slice(end, entity.offset).trim()
        )
            return [];
        end = entity.offset + entity.length;
        if (end > text.length) return [];
        previews.push({ kind: 'custom emoji', customEmojiId: entity.custom_emoji_id });
    }
    return text.slice(end).trim() ? [] : previews;
}

export function previewSources(message: MediaMessage): PreviewSource[] {
    if (message.sticker) return stickerPreview(message.sticker);
    if (message.photo?.length) return files('photo', photoPreview(message.photo));
    if (message.animation)
        return files('animation', message.animation.thumbnail, message.animation);
    if (message.video)
        return files(
            'video',
            photoPreview(message.video.cover),
            message.video.thumbnail,
            message.video,
        );
    if (message.video_note)
        return files('video note', message.video_note.thumbnail, message.video_note);
    if (message.live_photo)
        return files('live photo', photoPreview(message.live_photo.photo), message.live_photo);
    if (message.audio) return files('audio artwork', message.audio.thumbnail);
    if (message.document) {
        const kind = documentKind(message.document);
        return files(
            kind ? `${kind} file` : 'document thumbnail',
            message.document.thumbnail,
            kind ? message.document : undefined,
        );
    }
    if (message.paid_media)
        return message.paid_media.paid_media.flatMap((media) =>
            media.type === 'preview' ? [] : previewSources(media),
        );
    return customEmojiPreviews(message);
}
