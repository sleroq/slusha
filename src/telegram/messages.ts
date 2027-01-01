import { z } from 'zod';

const file = z.object({ file_id: z.string(), file_size: z.number().optional() });
const photo = file.extend({ width: z.number().optional(), height: z.number().optional() });
const photos = z.array(photo);
const mediaFile = file.extend({
    thumbnail: photo.optional(),
    file_name: z.string().optional(),
    mime_type: z.string().optional(),
    duration: z.number().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
    performer: z.string().optional(),
    title: z.string().optional(),
});
const video = mediaFile.extend({ cover: photos.optional() });
const livePhoto = file.extend({ photo: photos.optional() });
const sticker = mediaFile.extend({
    file_unique_id: z.string().optional(),
    is_animated: z.boolean().optional(),
    is_video: z.boolean().optional(),
});

const entities = z.array(
    z.object({
        type: z.string(),
        offset: z.number(),
        length: z.number(),
        url: z.string().optional(),
        custom_emoji_id: z.string().optional(),
    }),
);

// Only read visible text, not link targets, button actions or embedded media metadata.
type RichText =
    | string
    | RichText[]
    | {
          type?: string;
          text?: RichText;
          alternative_text?: string;
          expression?: string;
          button?: { text: RichText };
          credit?: RichText;
      };
const richText: z.ZodType<RichText> = z.lazy(() =>
    z.union([z.string(), z.array(richText), richSpan]),
);
const richSpan = z.object({
    type: z.string().optional(),
    text: richText.optional(),
    alternative_text: z.string().optional(),
    expression: z.string().optional(),
    button: z.object({ text: richText }).optional(),
    credit: richText.optional(),
});
const richBlock = z.object({
    type: z.string(),
    text: richText.optional(),
    expression: z.string().optional(),
    summary: richText.optional(),
    credit: richText.optional(),
    caption: richText.optional(),
    buttons: z.array(z.object({ text: richText })).optional(),
    cells: z.array(z.array(z.object({ text: richText.optional() }))).optional(),
    get blocks() {
        return z.array(richBlock).optional();
    },
    get items() {
        return z.array(z.object({ blocks: z.array(richBlock) })).optional();
    },
});

function inlineText(value: RichText | undefined): string {
    if (value === undefined) return '';
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(inlineText).join('');
    const text =
        value.alternative_text ?? value.expression ?? inlineText(value.button?.text ?? value.text);
    return value.credit ? [text, inlineText(value.credit)].join('\n') : text;
}

function blockText(block: z.infer<typeof richBlock>): string {
    return [
        inlineText(block.summary),
        inlineText(block.text),
        block.expression,
        block.blocks?.map(blockText).join('\n'),
        block.items?.map((item) => item.blocks.map(blockText).join('\n')).join('\n'),
        block.cells?.map((row) => row.map((cell) => inlineText(cell.text)).join('\t')).join('\n'),
        block.buttons?.map((button) => inlineText(button.text)).join(' '),
        inlineText(block.caption),
        inlineText(block.credit),
    ]
        .filter(Boolean)
        .join('\n');
}

export function richMessageText(message: MediaMessage) {
    return message.rich_message?.blocks.map(blockText).filter(Boolean).join('\n') || undefined;
}

export const previewFields = z.object({
    text: z.string().optional(),
    caption: z.string().optional(),
    entities: entities.optional(),
    caption_entities: entities.optional(),
    photo: photos.optional(),
    document: mediaFile.optional(),
    sticker: sticker.optional(),
    animation: mediaFile.optional(),
    video: video.optional(),
    video_note: mediaFile.optional(),
    audio: mediaFile.optional(),
    voice: mediaFile.optional(),
    poll: z
        .object({
            question: z.string(),
            options: z.array(z.object({ text: z.string(), voter_count: z.number().optional() })),
            total_voter_count: z.number().optional(),
            is_closed: z.boolean().optional(),
            type: z.string().optional(),
            allows_multiple_answers: z.boolean().optional(),
        })
        .optional(),
    location: z.object({ latitude: z.number(), longitude: z.number() }).optional(),
    venue: z
        .object({
            title: z.string(),
            address: z.string(),
            location: z.object({ latitude: z.number(), longitude: z.number() }),
        })
        .optional(),
    contact: z.object({ first_name: z.string(), last_name: z.string().optional() }).optional(),
    dice: z.object({ emoji: z.string(), value: z.number() }).optional(),
    game: z.object({ title: z.string(), description: z.string().optional() }).optional(),
    story: z.object({ id: z.number() }).optional(),
    invoice: z
        .object({ title: z.string(), currency: z.string(), total_amount: z.number() })
        .optional(),
    rich_message: z.object({ blocks: z.array(richBlock) }).optional(),
    checklist: z
        .object({
            title: z.string(),
            tasks: z.array(z.object({ text: z.string(), completion_date: z.number().optional() })),
        })
        .optional(),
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
type MediaFile = z.infer<typeof mediaFile>;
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
// Telegram's common photo sizes jump from 320 to 800, then 1280.
export const photoEdge = 1280;

function photoPreview(sizes: z.infer<typeof photos> | undefined, edge = previewEdge) {
    return (
        sizes?.findLast(({ width, height }) => Math.max(width ?? 0, height ?? 0) <= edge) ??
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
    if (message.photo?.length) return files('photo', photoPreview(message.photo, photoEdge));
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

export function describeAttachment(message: MediaMessage): string {
    function describe<T>(kind: string, details?: T) {
        const json = details && JSON.stringify(details);
        return `[Telegram attachment: ${kind}${json && json !== '{}' ? ` ${json}` : ''}]`;
    }
    function metadata(media: z.infer<typeof mediaFile>) {
        return {
            name: media.file_name,
            mimeType: media.mime_type,
            sizeBytes: media.file_size,
            durationSeconds: media.duration,
            width: media.width,
            height: media.height,
            performer: media.performer,
            title: media.title,
        };
    }

    if (message.animation) return describe('animation', metadata(message.animation));
    if (message.live_photo) return describe('live photo');
    if (message.photo?.length) return describe('photo');
    if (message.sticker) return describe('sticker');
    if (message.video) return describe('video', metadata(message.video));
    if (message.video_note) return describe('video note', metadata(message.video_note));
    if (message.voice) return describe('voice', metadata(message.voice));
    if (message.audio) return describe('audio', metadata(message.audio));
    if (message.document) return describe('document', metadata(message.document));
    if (message.paid_media)
        return describe('paid media', {
            types: message.paid_media.paid_media.map((item) => item.type),
        });
    if (message.poll) return describe('poll', previewFields.shape.poll.parse(message.poll));
    if (message.venue) return describe('venue', previewFields.shape.venue.parse(message.venue));
    if (message.location)
        return describe('location', previewFields.shape.location.parse(message.location));
    if (message.contact)
        return describe('contact', {
            name: [message.contact.first_name, message.contact.last_name].filter(Boolean).join(' '),
        });
    if (message.dice) return describe('dice', previewFields.shape.dice.parse(message.dice));
    if (message.game) return describe('game', previewFields.shape.game.parse(message.game));
    if (message.story) return describe('story');
    if (message.invoice)
        return describe('invoice', previewFields.shape.invoice.parse(message.invoice));
    if (message.rich_message)
        return (
            richMessageText(message) ??
            describe('rich message', { blocks: message.rich_message.blocks.length })
        );
    if (message.checklist)
        return describe('checklist', previewFields.shape.checklist.parse(message.checklist));
    return '';
}

export function hasMessageContent(message: MediaMessage): boolean {
    return Boolean(
        message.text ||
        message.caption ||
        message.animation ||
        message.live_photo ||
        message.photo?.length ||
        message.sticker ||
        message.video ||
        message.video_note ||
        message.voice ||
        message.audio ||
        message.document ||
        message.paid_media ||
        message.poll ||
        message.venue ||
        message.location ||
        message.contact ||
        message.dice ||
        message.game ||
        message.story ||
        message.invoice ||
        message.rich_message ||
        message.checklist,
    );
}
