import { and, eq, isNotNull, lte } from 'drizzle-orm';
import { GrammyError, type Api } from 'grammy';
import type { BusinessConnection } from 'grammy/types';
import { z } from 'zod';
import type { Db } from '../db/client';
import { businessChats, businessConnections, users } from '../db/schema';
import { PermanentTelegramError } from '../telegram/delivery';
import { replyInactivityMs } from './reply-policy';

const storedUserInfo = z.object({
    first_name: z.string().optional(),
    last_name: z.string().optional(),
    username: z.string().optional(),
});

// Synthetic negative safe-integer range strictly below any Telegram chat ID.
export const BUSINESS_CHAT_ID_CEILING = -1_000_000_000_000_000;

export function isBusinessChatId(chatId: number): boolean {
    return chatId <= BUSINESS_CHAT_ID_CEILING;
}

export type BusinessConnectionRow = typeof businessConnections.$inferSelect;
export type BusinessChatRow = typeof businessChats.$inferSelect;

export type ResolvedBusinessChat = {
    chatId: number;
    connectionId: string;
    ownerUserId: number;
    ownerChatId: number;
    peerChatId: number;
    isEnabled: boolean;
    canReply: boolean;
    canReadMessages: boolean;
    pendingReplyEventId: number | null;
    pendingReplyAt: Date | null;
    secretaryActiveUntil: Date | null;
};

export function formatPersonLabel(person: {
    first_name?: string;
    last_name?: string;
    username?: string;
}) {
    const fullName = [person.first_name, person.last_name].filter(Boolean).join(' ').trim();
    if (fullName && person.username) return `${fullName} (@${person.username})`;
    if (fullName) return fullName;
    if (person.username) return `@${person.username}`;
    return 'Unknown';
}

export async function saveBusinessConnection(db: Db, connection: BusinessConnection) {
    const [previous] = await db
        .select()
        .from(businessConnections)
        .where(eq(businessConnections.id, connection.id))
        .limit(1);

    await db
        .insert(users)
        .values({
            id: connection.user.id,
            username: connection.user.username,
            firstName: connection.user.first_name,
            info: connection.user,
            lastSeen: new Date(),
        })
        .onConflictDoUpdate({
            target: users.id,
            set: {
                username: connection.user.username,
                firstName: connection.user.first_name,
                info: connection.user,
                lastSeen: new Date(),
            },
        });

    const canReply = Boolean(connection.rights?.can_reply);
    const canReadMessages = Boolean(connection.rights?.can_read_messages);
    const connectedAt = new Date(connection.date * 1000);
    const updatedAt = new Date();

    const [current] = await db
        .insert(businessConnections)
        .values({
            id: connection.id,
            userId: connection.user.id,
            userChatId: connection.user_chat_id,
            isEnabled: connection.is_enabled,
            canReply,
            canReadMessages,
            rights: connection.rights ?? null,
            connectedAt,
            updatedAt,
        })
        .onConflictDoUpdate({
            target: businessConnections.id,
            set: {
                userId: connection.user.id,
                userChatId: connection.user_chat_id,
                isEnabled: connection.is_enabled,
                canReply,
                canReadMessages,
                rights: connection.rights ?? null,
                connectedAt,
                updatedAt,
            },
        })
        .returning();

    return { previous, current: current! };
}

export async function ensureBusinessConnection(
    db: Db,
    api: Api,
    connectionId: string,
): Promise<BusinessConnectionRow> {
    const [existing] = await db
        .select()
        .from(businessConnections)
        .where(eq(businessConnections.id, connectionId))
        .limit(1);
    if (existing) return existing;

    try {
        const fetched = await api.getBusinessConnection(connectionId);
        return (await saveBusinessConnection(db, fetched)).current;
    } catch (error) {
        if (error instanceof GrammyError && (error.error_code === 400 || error.error_code === 403))
            throw new PermanentTelegramError(error);
        throw error;
    }
}

export async function ensureBusinessChat(
    db: Db,
    connection: BusinessConnectionRow,
    peerChatId: number,
): Promise<BusinessChatRow> {
    const [row] = await db
        .insert(businessChats)
        .values({
            businessConnectionId: connection.id,
            ownerUserId: connection.userId,
            peerChatId,
        })
        .onConflictDoUpdate({
            target: [businessChats.ownerUserId, businessChats.peerChatId],
            set: { businessConnectionId: connection.id },
        })
        .returning();
    return row!;
}

export async function findBusinessChat(
    db: Db,
    storageChatId: number,
): Promise<ResolvedBusinessChat | undefined> {
    const [row] = await db
        .select({
            chatId: businessChats.chatId,
            connectionId: businessChats.businessConnectionId,
            ownerUserId: businessChats.ownerUserId,
            ownerChatId: businessConnections.userChatId,
            peerChatId: businessChats.peerChatId,
            isEnabled: businessConnections.isEnabled,
            canReply: businessConnections.canReply,
            canReadMessages: businessConnections.canReadMessages,
            pendingReplyEventId: businessChats.pendingReplyEventId,
            pendingReplyAt: businessChats.pendingReplyAt,
            secretaryActiveUntil: businessChats.secretaryActiveUntil,
        })
        .from(businessChats)
        .innerJoin(
            businessConnections,
            eq(businessConnections.id, businessChats.businessConnectionId),
        )
        .where(eq(businessChats.chatId, storageChatId))
        .limit(1);
    return row;
}

export async function findBusinessChatByPeer(
    db: Db,
    connectionId: string,
    peerChatId: number,
): Promise<BusinessChatRow | undefined> {
    const [connection] = await db
        .select({ userId: businessConnections.userId })
        .from(businessConnections)
        .where(eq(businessConnections.id, connectionId))
        .limit(1);
    if (!connection) return undefined;

    const [row] = await db
        .select()
        .from(businessChats)
        .where(
            and(
                eq(businessChats.ownerUserId, connection.userId),
                eq(businessChats.peerChatId, peerChatId),
            ),
        )
        .limit(1);
    return row;
}

export async function markSecretaryActivity(
    db: Pick<Db, 'update'>,
    chatId: number,
    occurredAt: Date,
) {
    await db
        .update(businessChats)
        .set({ secretaryActiveUntil: new Date(occurredAt.getTime() + replyInactivityMs) })
        .where(eq(businessChats.chatId, chatId));
}

export async function handBackBusinessChat(db: Db, chatId: number) {
    await db
        .update(businessChats)
        .set({ pendingReplyEventId: null, pendingReplyAt: null, secretaryActiveUntil: null })
        .where(eq(businessChats.chatId, chatId));
}

export async function setBusinessReply(
    db: Db,
    chatId: number,
    pending: { eventId: number; at: Date } | null,
) {
    await db
        .update(businessChats)
        .set({
            pendingReplyEventId: pending?.eventId ?? null,
            pendingReplyAt: pending?.at ?? null,
        })
        .where(eq(businessChats.chatId, chatId));
}

export function dueBusinessReplies(db: Db, now: Date) {
    return db
        .select({ chatId: businessChats.chatId })
        .from(businessChats)
        .where(
            and(
                isNotNull(businessChats.pendingReplyEventId),
                lte(businessChats.pendingReplyAt, now),
            ),
        );
}

export async function findBusinessOwnerLabel(db: Db, ownerUserId: number): Promise<string> {
    const [row] = await db
        .select({ firstName: users.firstName, username: users.username, info: users.info })
        .from(users)
        .where(eq(users.id, ownerUserId))
        .limit(1);
    if (!row) return `user ${ownerUserId}`;
    const parsed = storedUserInfo.safeParse(row.info);
    const info = parsed.success ? parsed.data : undefined;
    return formatPersonLabel({
        first_name: info?.first_name ?? row.firstName,
        last_name: info?.last_name,
        username: info?.username ?? row.username ?? undefined,
    });
}
