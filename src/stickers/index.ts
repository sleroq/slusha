import { and, eq, gte, inArray, isNotNull, like, lt, notInArray, sql } from 'drizzle-orm';
import type { Api } from 'grammy';
import type { Message, MessageReactionUpdated, ReactionType, Sticker } from 'grammy/types';
import { z } from 'zod';
import type { Db } from '../db/client';
import { chatStickers, stickers } from '../db/schema';
import rawBuiltins from './builtins.json';
import { sanitizeStickerRef, type StickerDescriber } from './describe';

export { createStickerDescriber, sanitizeStickerRef } from './describe';
export type {
    StickerDescriber,
    StickerDescriptionResult,
    StickerDescriptionTarget,
} from './describe';

export const maxLearnedPerChat = 25;
export const minUsesToPromote = 2;
export const maxUnlikedBotStreak = 3;
export const maxDescriptionAttempts = 3;
const maxConcurrentDescriptions = 2;

const dislikeEmojis = new Set(['👎', '🤮', '💩', '😡', '🤬', '🖕']);

const builtinStickerSchema = z
    .object({
        ref: z.string().trim().min(1).max(64).optional(),
        fileId: z.string().trim().min(1).optional(),
        fileUniqueId: z.string().trim().min(1).optional(),
        setName: z.string().trim().min(1).optional(),
        description: z.string().trim().min(1).max(300).optional(),
        emoji: z.string().trim().min(1).max(32).optional(),
        kind: z.enum(['static', 'animated', 'video']).optional(),
        thumbnailFileId: z.string().trim().min(1).optional(),
    })
    .refine(
        (item) => Boolean(item.fileId || (item.setName && item.fileUniqueId)),
        'Builtin sticker requires fileId or both setName and fileUniqueId',
    );
const builtinStickersSchema = z.array(builtinStickerSchema);
export type BuiltinSticker = z.infer<typeof builtinStickerSchema>;

const storedStickerPayload = z.object({
    sticker: z
        .object({
            file_id: z.string(),
            file_unique_id: z.string(),
            emoji: z.string().optional(),
            set_name: z.string().optional(),
            is_animated: z.boolean().optional(),
            is_video: z.boolean().optional(),
            thumbnail: z.object({ file_id: z.string() }).optional(),
        })
        .optional(),
});

export type StickerOption = {
    ref: string;
    description: string;
    fileId: string;
    fileUniqueId: string;
    builtin: boolean;
};

export type StickerLabel = {
    ref: string;
    description: string;
};

export async function lookupStickerLabels(
    db: Db,
    fileUniqueIds: readonly string[],
): Promise<Map<string, StickerLabel>> {
    const unique = [...new Set(fileUniqueIds.filter(Boolean))];
    if (unique.length === 0) return new Map();
    const rows = await db
        .select({
            fileUniqueId: stickers.fileUniqueId,
            ref: stickers.ref,
            description: stickers.description,
        })
        .from(stickers)
        .where(
            and(
                inArray(stickers.fileUniqueId, unique),
                isNotNull(stickers.ref),
                isNotNull(stickers.description),
            ),
        );
    return new Map(
        rows.map((row) => [row.fileUniqueId, { ref: row.ref!, description: row.description! }]),
    );
}

export function loadDefaultBuiltins(): BuiltinSticker[] {
    return builtinStickersSchema.parse(rawBuiltins);
}

export function reactionSentiment(reactions: readonly ReactionType[]): -1 | 0 | 1 {
    if (reactions.length === 0) return 0;
    for (const reaction of reactions) {
        if (reaction.type === 'emoji' && dislikeEmojis.has(reaction.emoji)) return -1;
    }
    return 1;
}

function stickerKind(sticker: { is_animated?: boolean; is_video?: boolean }) {
    if (sticker.is_animated) return 'animated';
    if (sticker.is_video) return 'video';
    return 'static';
}

function isGroupChat(chatType: string) {
    return chatType === 'group' || chatType === 'supergroup';
}

function isPromoted(stats: { useCount: number; botUnlikedStreak: number }): boolean {
    return stats.useCount >= minUsesToPromote && stats.botUnlikedStreak < maxUnlikedBotStreak;
}

function rankScore(
    stats: {
        useCount: number;
        likeCount: number;
        botLikeCount: number;
        botUnlikedStreak: number;
        lastUsedAt: Date;
        lastLikedAt: Date | null;
    },
    now: number,
): number {
    const latestActivityMs = Math.max(
        stats.lastUsedAt.getTime(),
        stats.lastLikedAt?.getTime() ?? 0,
    );
    const ageDays = Math.max(0, (now - latestActivityMs) / (24 * 60 * 60 * 1000));
    const recency = 1 / (1 + ageDays / 30);
    const affinity = Math.max(
        0,
        stats.useCount + stats.likeCount * 3 + stats.botLikeCount * 4 - stats.botUnlikedStreak * 2,
    );
    return affinity * recency;
}

const postgresErrorSchema = z.object({
    code: z.string().optional(),
    cause: z.object({ code: z.string().optional() }).optional(),
});

type DescriptionJob = {
    fileUniqueId: string;
    account?: { chatId: number; userId: number };
    preferredRef?: string | null;
};

export function createStickers({
    db,
    describe,
    api,
    builtins = loadDefaultBuiltins(),
    onError = (error) => console.error('Sticker description failed:', error),
    now = () => Date.now(),
}: {
    db: Db;
    describe?: StickerDescriber;
    api?: Pick<Api, 'getFile' | 'getStickerSet'>;
    builtins?: readonly BuiltinSticker[];
    onError?: (error: Error) => void;
    now?: () => number;
}) {
    const parsedBuiltins = builtinStickersSchema.parse(builtins);
    const queue: DescriptionJob[] = [];
    const queued = new Set<string>();
    const active = new Set<Promise<void>>();
    let closed = false;

    async function assignUniqueRef(
        fileUniqueId: string,
        baseRef: string,
        description?: string,
    ): Promise<string> {
        const base = sanitizeStickerRef(baseRef);
        const prefix = base.slice(0, 28).replace(/[\\%_]/g, '\\$&');
        const existingRows = await db
            .select({ fileUniqueId: stickers.fileUniqueId, ref: stickers.ref })
            .from(stickers)
            .where(like(stickers.ref, `${prefix}%`));
        const taken = new Set(
            existingRows
                .filter((row) => row.fileUniqueId !== fileUniqueId && row.ref !== null)
                .map((row) => row.ref!),
        );

        for (let suffix = 0; suffix < 100; suffix++) {
            const candidate = suffix === 0 ? base : `${base.slice(0, 28)}_${suffix + 1}`;
            if (taken.has(candidate)) continue;
            try {
                const updatedAt = new Date(now());
                const patch =
                    description !== undefined
                        ? { ref: candidate, description, updatedAt }
                        : { ref: candidate, updatedAt };
                await db.update(stickers).set(patch).where(eq(stickers.fileUniqueId, fileUniqueId));
                return candidate;
            } catch (error) {
                const parsed = postgresErrorSchema.safeParse(error);
                if (
                    parsed.success &&
                    (parsed.data.code === '23505' || parsed.data.cause?.code === '23505')
                ) {
                    taken.add(candidate);
                    continue;
                }
                throw error;
            }
        }
        throw new Error(`Could not assign unique ref for sticker ${fileUniqueId}`);
    }

    async function runDescription(job: DescriptionJob) {
        if (!describe || closed) return;
        const [row] = await db
            .select()
            .from(stickers)
            .where(eq(stickers.fileUniqueId, job.fileUniqueId))
            .limit(1);
        if (!row) return;
        if (row.description && row.ref) return;
        if (row.descriptionAttempts >= maxDescriptionAttempts) return;

        try {
            const result = await describe(
                {
                    fileUniqueId: row.fileUniqueId,
                    fileId: row.fileId,
                    thumbnailFileId: row.thumbnailFileId,
                    kind: row.kind,
                    emoji: row.emoji,
                    setName: row.setName,
                    preferredRef: job.preferredRef ?? row.ref,
                },
                job.account,
            );
            if (result.status === 'no-model' || result.status === 'budget-exhausted') return;
            if (result.status === 'unavailable') {
                await db
                    .update(stickers)
                    .set({
                        descriptionAttempts: sql`${stickers.descriptionAttempts} + 1`,
                        updatedAt: new Date(now()),
                    })
                    .where(eq(stickers.fileUniqueId, row.fileUniqueId));
                return;
            }
            await assignUniqueRef(row.fileUniqueId, row.ref ?? result.ref, result.description);
        } catch (error) {
            await db
                .update(stickers)
                .set({
                    descriptionAttempts: sql`${stickers.descriptionAttempts} + 1`,
                    updatedAt: new Date(now()),
                })
                .where(eq(stickers.fileUniqueId, row.fileUniqueId))
                .catch(() => {});
            onError(error instanceof Error ? error : new Error(String(error)));
        }
    }

    function pump() {
        while (!closed && active.size < maxConcurrentDescriptions && queue.length > 0) {
            const job = queue.shift()!;
            const worker = runDescription(job).finally(() => {
                queued.delete(job.fileUniqueId);
                active.delete(worker);
                pump();
            });
            active.add(worker);
        }
    }

    function enqueueDescription(job: DescriptionJob) {
        if (!describe || closed || queued.has(job.fileUniqueId)) return;
        queued.add(job.fileUniqueId);
        queue.push(job);
        pump();
    }

    async function maybeEnqueueDescription(fileUniqueId: string, chatId: number, userId: number) {
        const [sticker] = await db
            .select({
                ref: stickers.ref,
                description: stickers.description,
                descriptionAttempts: stickers.descriptionAttempts,
            })
            .from(stickers)
            .where(eq(stickers.fileUniqueId, fileUniqueId))
            .limit(1);
        if (!sticker) return;
        if (sticker.description && sticker.ref) return;
        if (sticker.descriptionAttempts >= maxDescriptionAttempts) return;
        enqueueDescription({
            fileUniqueId,
            account: { chatId, userId },
            preferredRef: sticker.ref,
        });
    }

    async function resolveBuiltinUniqueId(entry: BuiltinSticker, fileId: string): Promise<string> {
        if (entry.fileUniqueId) return entry.fileUniqueId;
        if (api) {
            try {
                const file = await api.getFile(fileId);
                if (file.file_unique_id) return file.file_unique_id;
            } catch {
                // Fall back to deterministic local key when Telegram cannot resolve the file yet.
            }
        }
        return `builtin:${entry.ref ? sanitizeStickerRef(entry.ref) : fileId}`;
    }

    async function loadStickerSets(entries: readonly BuiltinSticker[]) {
        const bySet = new Map<string, Map<string, Sticker>>();
        const failedSets = new Set<string>();
        if (!api) return { bySet, failedSets };
        const setNames = [
            ...new Set(entries.map((entry) => entry.setName).filter((name) => name !== undefined)),
        ];
        await Promise.all(
            setNames.map(async (setName) => {
                try {
                    const set = await api.getStickerSet(setName);
                    bySet.set(
                        setName,
                        new Map(set.stickers.map((item) => [item.file_unique_id, item])),
                    );
                } catch (error) {
                    failedSets.add(setName);
                    onError(
                        error instanceof Error
                            ? error
                            : new Error(`Could not load sticker set ${setName}: ${String(error)}`),
                    );
                }
            }),
        );
        return { bySet, failedSets };
    }

    async function syncBuiltins() {
        const currentTime = new Date(now());
        const activeIds: string[] = [];
        const { bySet: stickerSets, failedSets } = await loadStickerSets(parsedBuiltins);

        for (const entry of parsedBuiltins) {
            const fromSet =
                entry.setName && entry.fileUniqueId
                    ? stickerSets.get(entry.setName)?.get(entry.fileUniqueId)
                    : undefined;
            const [existingByUniqueId] = entry.fileUniqueId
                ? await db
                      .select()
                      .from(stickers)
                      .where(eq(stickers.fileUniqueId, entry.fileUniqueId))
                      .limit(1)
                : [];
            const fileId = fromSet?.file_id ?? entry.fileId ?? existingByUniqueId?.fileId;
            if (!fileId) {
                onError(
                    new Error(
                        `Could not resolve built-in sticker ${entry.ref ?? entry.fileUniqueId ?? 'unknown'} from set ${entry.setName ?? 'none'}`,
                    ),
                );
                continue;
            }
            const fileUniqueId =
                fromSet?.file_unique_id ?? (await resolveBuiltinUniqueId(entry, fileId));
            const thumbnailFileId = fromSet?.thumbnail?.file_id ?? entry.thumbnailFileId;
            const emoji = entry.emoji ?? fromSet?.emoji;
            const kind = entry.kind ?? (fromSet ? stickerKind(fromSet) : 'static');
            const setName = entry.setName ?? fromSet?.set_name;
            activeIds.push(fileUniqueId);
            const explicitRef = entry.ref ? sanitizeStickerRef(entry.ref) : undefined;
            const existing =
                existingByUniqueId && existingByUniqueId.fileUniqueId === fileUniqueId
                    ? existingByUniqueId
                    : (
                          await db
                              .select()
                              .from(stickers)
                              .where(eq(stickers.fileUniqueId, fileUniqueId))
                              .limit(1)
                      )[0];

            if (!existing) {
                await db.insert(stickers).values({
                    fileUniqueId,
                    fileId,
                    thumbnailFileId: thumbnailFileId ?? null,
                    ref: null,
                    emoji: emoji ?? null,
                    setName: setName ?? null,
                    kind,
                    description: entry.description ?? null,
                    builtin: true,
                    createdAt: currentTime,
                    updatedAt: currentTime,
                });
                if (explicitRef) {
                    await assignUniqueRef(fileUniqueId, explicitRef, entry.description);
                }
            } else {
                await db
                    .update(stickers)
                    .set({
                        fileId,
                        thumbnailFileId: thumbnailFileId ?? existing.thumbnailFileId,
                        emoji: emoji ?? existing.emoji,
                        setName: setName ?? existing.setName,
                        kind: entry.kind ?? (fromSet ? stickerKind(fromSet) : existing.kind),
                        description: entry.description ?? existing.description,
                        builtin: true,
                        updatedAt: currentTime,
                    })
                    .where(eq(stickers.fileUniqueId, fileUniqueId));
                if (explicitRef && existing.ref !== explicitRef) {
                    await assignUniqueRef(fileUniqueId, explicitRef);
                }
            }

            if (!entry.description || !explicitRef) {
                const [refreshed] = await db
                    .select({
                        ref: stickers.ref,
                        description: stickers.description,
                        descriptionAttempts: stickers.descriptionAttempts,
                    })
                    .from(stickers)
                    .where(eq(stickers.fileUniqueId, fileUniqueId))
                    .limit(1);
                if (
                    refreshed &&
                    (!refreshed.description || !refreshed.ref) &&
                    refreshed.descriptionAttempts < maxDescriptionAttempts
                ) {
                    enqueueDescription({
                        fileUniqueId,
                        preferredRef: explicitRef ?? refreshed.ref,
                    });
                }
            }
        }

        if (failedSets.size > 0) return;
        if (activeIds.length > 0) {
            await db
                .update(stickers)
                .set({ builtin: false, updatedAt: currentTime })
                .where(
                    and(eq(stickers.builtin, true), notInArray(stickers.fileUniqueId, activeIds)),
                );
        } else {
            await db
                .update(stickers)
                .set({ builtin: false, updatedAt: currentTime })
                .where(eq(stickers.builtin, true));
        }
    }

    async function upsertStickerMeta(
        media: NonNullable<z.infer<typeof storedStickerPayload>['sticker']>,
    ) {
        const currentTime = new Date(now());
        await db
            .insert(stickers)
            .values({
                fileUniqueId: media.file_unique_id,
                fileId: media.file_id,
                thumbnailFileId: media.thumbnail?.file_id ?? null,
                emoji: media.emoji ?? null,
                setName: media.set_name ?? null,
                kind: stickerKind(media),
                createdAt: currentTime,
                updatedAt: currentTime,
            })
            .onConflictDoUpdate({
                target: stickers.fileUniqueId,
                set: {
                    fileId: media.file_id,
                    thumbnailFileId: media.thumbnail?.file_id ?? sql`${stickers.thumbnailFileId}`,
                    emoji: media.emoji ?? sql`${stickers.emoji}`,
                    setName: media.set_name ?? sql`${stickers.setName}`,
                    updatedAt: currentTime,
                },
            });
    }

    async function observeMessage(message: Message) {
        if (!isGroupChat(message.chat.type) || !message.sticker || message.from?.is_bot) return;
        const media = message.sticker;
        const currentTime = new Date(now());
        await upsertStickerMeta(media);

        const [chatRow] = await db
            .insert(chatStickers)
            .values({
                chatId: message.chat.id,
                fileUniqueId: media.file_unique_id,
                useCount: 1,
                likeCount: 0,
                firstUsedAt: currentTime,
                lastUsedAt: currentTime,
            })
            .onConflictDoUpdate({
                target: [chatStickers.chatId, chatStickers.fileUniqueId],
                set: {
                    useCount: sql`${chatStickers.useCount} + 1`,
                    lastUsedAt: currentTime,
                },
            })
            .returning();

        if (chatRow && isPromoted(chatRow)) {
            await maybeEnqueueDescription(
                media.file_unique_id,
                message.chat.id,
                message.from?.id ?? 0,
            );
        }
    }

    async function observeReaction(
        reaction: MessageReactionUpdated,
        target: { kind: string; userId: number | null; optedOut: boolean; payload: unknown },
    ) {
        if (!isGroupChat(reaction.chat.type) || reaction.user?.is_bot || target.optedOut) return;
        if (target.kind !== 'message' && target.kind !== 'bot_message') return;

        const parsed = storedStickerPayload.safeParse(target.payload);
        const media = parsed.success ? parsed.data.sticker : undefined;
        if (!media) return;

        if (
            target.kind === 'message' &&
            reaction.user?.id !== undefined &&
            target.userId !== null &&
            reaction.user.id === target.userId
        ) {
            return;
        }

        const previousSentiment = reactionSentiment(reaction.old_reaction);
        const nextSentiment = reactionSentiment(reaction.new_reaction);
        const delta = nextSentiment - previousSentiment;
        if (delta === 0) return;
        // Removing a dislike raises sentiment back to 0, but should not count as a fresh like.
        const addedLike = nextSentiment > 0 && delta > 0;

        const currentTime = new Date(now());
        if (target.kind === 'bot_message') {
            const update = addedLike
                ? {
                      likeCount: sql`${chatStickers.likeCount} + ${delta}`,
                      botLikeCount: sql`${chatStickers.botLikeCount} + ${delta}`,
                      botUnlikedStreak: 0,
                      lastLikedAt: currentTime,
                  }
                : {
                      likeCount: sql`${chatStickers.likeCount} + ${delta}`,
                      botLikeCount: sql`${chatStickers.botLikeCount} + ${delta}`,
                  };
            await db
                .update(chatStickers)
                .set(update)
                .where(
                    and(
                        eq(chatStickers.chatId, reaction.chat.id),
                        eq(chatStickers.fileUniqueId, media.file_unique_id),
                    ),
                );
            return;
        }

        await upsertStickerMeta(media);
        const conflictUpdate = addedLike
            ? {
                  likeCount: sql`${chatStickers.likeCount} + ${delta}`,
                  botUnlikedStreak: 0,
                  lastLikedAt: currentTime,
              }
            : {
                  likeCount: sql`${chatStickers.likeCount} + ${delta}`,
              };
        const [chatRow] = await db
            .insert(chatStickers)
            .values({
                chatId: reaction.chat.id,
                fileUniqueId: media.file_unique_id,
                useCount: 1,
                likeCount: delta,
                firstUsedAt: currentTime,
                lastUsedAt: currentTime,
                lastLikedAt: addedLike ? currentTime : null,
            })
            .onConflictDoUpdate({
                target: [chatStickers.chatId, chatStickers.fileUniqueId],
                set: conflictUpdate,
            })
            .returning();

        if (chatRow && isPromoted(chatRow)) {
            await maybeEnqueueDescription(
                media.file_unique_id,
                reaction.chat.id,
                reaction.user?.id ?? 0,
            );
        }
    }

    async function recordBotSend(chatId: number, fileUniqueId: string) {
        await db
            .update(chatStickers)
            .set({
                botSentCount: sql`${chatStickers.botSentCount} + 1`,
                botUnlikedStreak: sql`${chatStickers.botUnlikedStreak} + 1`,
                lastBotSentAt: new Date(now()),
            })
            .where(
                and(eq(chatStickers.chatId, chatId), eq(chatStickers.fileUniqueId, fileUniqueId)),
            );
    }

    async function palette(chatId: number): Promise<StickerOption[]> {
        const builtinRows = await db
            .select({
                fileUniqueId: stickers.fileUniqueId,
                fileId: stickers.fileId,
                ref: stickers.ref,
                description: stickers.description,
            })
            .from(stickers)
            .where(
                and(
                    eq(stickers.builtin, true),
                    isNotNull(stickers.ref),
                    isNotNull(stickers.description),
                ),
            );

        const builtinIds = new Set(builtinRows.map((row) => row.fileUniqueId));
        const learnedRows = await db
            .select({
                fileUniqueId: stickers.fileUniqueId,
                fileId: stickers.fileId,
                ref: stickers.ref,
                description: stickers.description,
                useCount: chatStickers.useCount,
                likeCount: chatStickers.likeCount,
                botLikeCount: chatStickers.botLikeCount,
                botUnlikedStreak: chatStickers.botUnlikedStreak,
                lastUsedAt: chatStickers.lastUsedAt,
                lastLikedAt: chatStickers.lastLikedAt,
            })
            .from(chatStickers)
            .innerJoin(stickers, eq(chatStickers.fileUniqueId, stickers.fileUniqueId))
            .where(
                and(
                    eq(chatStickers.chatId, chatId),
                    gte(chatStickers.useCount, minUsesToPromote),
                    lt(chatStickers.botUnlikedStreak, maxUnlikedBotStreak),
                    isNotNull(stickers.ref),
                    isNotNull(stickers.description),
                ),
            );

        const currentMs = now();
        const topLearned = learnedRows
            .filter((row) => !builtinIds.has(row.fileUniqueId))
            .map((row) => ({ row, score: rankScore(row, currentMs) }))
            .sort((a, b) => {
                if (b.score !== a.score) return b.score - a.score;
                return a.row.fileUniqueId.localeCompare(b.row.fileUniqueId);
            })
            .slice(0, maxLearnedPerChat)
            .map(({ row }) => ({
                ref: row.ref!,
                description: row.description!,
                fileId: row.fileId,
                fileUniqueId: row.fileUniqueId,
                builtin: false,
            }))
            .sort((a, b) => a.ref.localeCompare(b.ref));

        const builtinOptions = builtinRows
            .map((row) => ({
                ref: row.ref!,
                description: row.description!,
                fileId: row.fileId,
                fileUniqueId: row.fileUniqueId,
                builtin: true,
            }))
            .sort((a, b) => a.ref.localeCompare(b.ref));

        return [...builtinOptions, ...topLearned];
    }

    async function resolve(chatId: number, ref: string): Promise<StickerOption> {
        const normalized = ref.trim();
        const items = await palette(chatId);
        const found = items.find((item) => item.ref === normalized);
        if (!found) throw new Error(`Unknown sticker reference: ${ref}`);
        return found;
    }

    function labels(fileUniqueIds: readonly string[]): Promise<Map<string, StickerLabel>> {
        return lookupStickerLabels(db, fileUniqueIds);
    }

    async function waitForIdle() {
        while (active.size > 0 || queue.length > 0) {
            await Promise.all(active);
        }
    }

    async function close() {
        closed = true;
        queue.length = 0;
        await Promise.all(active);
    }

    return {
        syncBuiltins,
        observeMessage,
        observeReaction,
        recordBotSend,
        palette,
        resolve,
        labels,
        waitForIdle,
        close,
    };
}

export type Stickers = ReturnType<typeof createStickers>;
