import {
    defineDoc,
    defineDocFamily,
    defineExtension,
    defineTask,
    defineTool,
    section,
    type ConversationId,
    type TaskId,
} from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { z } from 'zod';
import { isBusinessChatId } from '../bot/business';
import type { AgentKey } from './index';

export type ReminderSource = { eventId: number; userId: number; sourceRef?: string; dm?: boolean };
export type Reminder = {
    id: string;
    chatId: number;
    topicId: number;
    userId: number;
    sourceRef?: string;
    originChatId?: number;
    text: string;
    dueAt: number;
};

export type ReminderActions = {
    source(key: AgentKey): Promise<ReminderSource | undefined>;
    fire(reminder: Reminder, claim: () => Promise<boolean>, signal: AbortSignal): Promise<void>;
};

const ReminderQueue = defineDoc<{ conversationId?: ConversationId }>({
    kind: 'slusha.reminder-queue',
    version: 1,
    scope: 'session',
    initial: () => ({}),
    checkpointWhen: () => true,
});

const PendingReminders = defineDoc<{
    reminders: Record<string, { text: string; dueAt: number; started: boolean; taskId?: TaskId }>;
}>({
    kind: 'slusha.pending-reminders',
    version: 1,
    scope: 'conversation',
    history: 'latest',
    fork: 'initial',
    initial: () => ({ reminders: {} }),
    checkpointWhen: () => true,
});

// Retry of the originating run must not reschedule a reminder that was canceled or already fired.
const ReminderReceipt = defineDocFamily<{ dueAt?: number }, null>({
    kind: 'slusha.reminder-receipt',
    version: 1,
    scope: 'session',
    family: true,
    initial: () => ({}),
    checkpointWhen: () => true,
});

const dateTime = z.iso.datetime({ offset: true });
const reminderId = /^r[1-9]\d*$/;

export function createReminderExtension(
    actions: ReminderActions,
    resolveKey: (id: ConversationId) => AgentKey,
    ensureConversationId: (key: AgentKey) => Promise<ConversationId>,
    abortTask?: (taskId: TaskId) => Promise<unknown>,
) {
    const FireReminder = defineTask<
        Reminder & { chatConversationId: ConversationId },
        { phase: 'wait' } | { phase: 'fire' },
        null
    >({
        name: 'slusha.reminder',
        version: 1,
        initial: () => ({ phase: 'wait' }),
        phases: {
            wait: (task, runtime, context) =>
                runtime.sleepUntil(task.input.dueAt, { phase: 'fire' }, context),
            fire: async (task, runtime, context) => {
                const { chatConversationId, ...reminder } = task.input;
                let claimed = false;
                // Claim inside the chat lane, so a cancellation ahead of this turn wins.
                async function claim() {
                    runtime.signal.throwIfAborted();
                    let found = false;
                    await runtime.commit(async (tx) => {
                        const doc = await tx.doc(PendingReminders, chatConversationId);
                        const pending = doc.reminders[reminder.id];
                        if (pending) {
                            pending.started = true;
                            found = true;
                        }
                    }, context);
                    claimed = found;
                    return found;
                }

                let failure: string | undefined;
                try {
                    await actions.fire(reminder, claim, runtime.signal);
                } catch (error) {
                    runtime.signal.throwIfAborted();
                    runtime.report(error);
                    if (!claimed) throw error;
                    failure = 'Could not process the reminder turn';
                }
                await runtime.commit(async (tx) => {
                    const doc = await tx.doc(PendingReminders, chatConversationId);
                    delete doc.reminders[reminder.id];
                    return {
                        status: 'terminal',
                        outcome: failure
                            ? { status: 'failed', error: { message: failure } }
                            : { status: 'completed', result: null },
                    };
                }, context);
            },
        },
        abort: (task, runtime, context) =>
            runtime.commit(async (tx) => {
                const doc = await tx.doc(PendingReminders, task.input.chatConversationId);
                delete doc.reminders[task.input.id];
                return { status: 'terminal', outcome: { status: 'aborted' } };
            }, context),
    });

    function output(text: string) {
        return { output: [{ type: 'text' as const, text }] };
    }

    return defineExtension({
        name: 'slusha-reminders',
        tasks: [FireReminder],
        sections: [
            section('reminders', ({ agent, conversationId }) => {
                const { chatId } = resolveKey(conversationId);
                const groupReminder =
                    chatId < 0 &&
                    !isBusinessChatId(chatId) &&
                    agent.callable.some((tool) => tool.name === 'send_dm')
                        ? ' Group reminders are delivered privately to the requester. Make group task text self-contained without group message references and confirm successful scheduling using tools.send_dm({ text }), not a group reply.'
                        : '';
                return `Use schedule_reminder only when the user explicitly asks you to do something later.${groupReminder} Use list_reminders and cancel_reminder to manage reminders in private chats. A current input starting with “Scheduled reminder triggered (not a new Telegram message).” means a saved task is due now. Act on its task text now, not when it was originally scheduled. For a simple reminder, send the user the reminder with tools.send_reply using the supplied original message reference, or without a ref if none is supplied. For an actionable task, use the available tools as appropriate and tell the user the result. Do not schedule the same reminder again, ask the user to repeat it, or treat past reminder inputs in history as new triggers.`;
            }),
        ],
        tools: [
            defineTool({
                name: 'schedule_reminder',
                description:
                    'Schedule one future task explicitly requested in Telegram. A group reminder requires the requester to have started a private chat with the bot. Its text is delivered to you as a new reminder turn at that time. Include everything you will need to act then; for group requests, make it self-contained without group message references. Use list_reminders to check the current UTC time. If the local time or timezone is unclear, ask the user. Confirm only on success.',
                parameters: obj({
                    text: str({ minLength: 1, maxLength: 2000 }),
                    dueAt: str({
                        description:
                            'ISO 8601 date and time with UTC offset, e.g. 2027-03-15T09:00:00+03:00.',
                    }),
                }),
                replay: 'safe',
                execute: async (args, api, context) => {
                    const key = resolveKey(api.conversationId);
                    const source = await actions.source(key);
                    if (!source)
                        throw new Error(
                            'Start a private chat with the bot before asking for a group reminder',
                        );

                    const id = `r${source.eventId}`;
                    const text = args.text.trim();
                    const parsedDate = dateTime.safeParse(args.dueAt);
                    if (!parsedDate.success) {
                        throw new Error(
                            'dueAt must be an ISO 8601 timestamp with a UTC offset, e.g. 2027-03-15T09:00:00+03:00',
                        );
                    }
                    const dueAt = Date.parse(parsedDate.data);
                    const destination = source.dm ? { chatId: source.userId, topicId: 0 } : key;
                    const chatConversationId = source.dm
                        ? await ensureConversationId(destination)
                        : api.conversationId;

                    return api.commit(async (tx) => {
                        const receipt = await tx.doc(ReminderReceipt, id, null);
                        if (receipt.dueAt !== undefined)
                            return output(
                                `Reminder ${id} was already scheduled for ${new Date(receipt.dueAt).toISOString()}.`,
                            );
                        if (!text || !Number.isFinite(dueAt) || dueAt <= api.now())
                            throw new Error('A reminder needs text and a valid future time');

                        const queue = await tx.doc(ReminderQueue);
                        // Chat recovery aborts chat-owned background work. Timers use a separate owner.
                        queue.conversationId ??= (
                            await tx.createConversation({ ownership: { kind: 'ownerless' } })
                        ).id;
                        const pending = await tx.doc(PendingReminders, chatConversationId);
                        const task = await tx.createTask(
                            FireReminder,
                            {
                                ...destination,
                                id,
                                userId: source.userId,
                                ...(source.dm
                                    ? { originChatId: key.chatId }
                                    : { sourceRef: source.sourceRef }),
                                text,
                                dueAt,
                                chatConversationId,
                            },
                            {
                                ownership: { kind: 'conversation' },
                                conversationId: queue.conversationId,
                                background: true,
                            },
                        );

                        pending.reminders[id] = { text, dueAt, started: false, taskId: task };
                        receipt.dueAt = dueAt;
                        return output(
                            `Scheduled reminder ${id} for ${new Date(dueAt).toISOString()}.`,
                        );
                    }, context);
                },
            }),
            defineTool({
                name: 'list_reminders',
                description:
                    'Show the current UTC time and list pending reminders in the current private Telegram chat, including IDs for cancellation. In groups, only the time is shown.',
                parameters: obj({}),
                replay: 'safe',
                execute: async (_args, api, context) => {
                    const key = resolveKey(api.conversationId);
                    const source = await actions.source(key);
                    if (!source) {
                        if (key.chatId < 0) {
                            throw new Error(
                                'Start a private chat with the bot before asking for a group reminder',
                            );
                        }
                        return output(
                            JSON.stringify({
                                now: new Date(api.now()).toISOString(),
                                reminders: [],
                            }),
                        );
                    }
                    if (source.dm)
                        return output(
                            JSON.stringify({
                                now: new Date(api.now()).toISOString(),
                                reminders: [],
                            }),
                        );
                    const doc = await api.snapshot(PendingReminders, api.conversationId, context);
                    const reminders = Object.entries(doc?.reminders ?? {})
                        .filter(([, reminder]) => !reminder.started)
                        .sort(([, a], [, b]) => a.dueAt - b.dueAt)
                        .map(([id, { dueAt, text }]) => ({
                            id,
                            dueAt: new Date(dueAt).toISOString(),
                            text,
                        }));
                    return output(
                        JSON.stringify({ now: new Date(api.now()).toISOString(), reminders }),
                    );
                },
            }),
            defineTool({
                name: 'cancel_reminder',
                description:
                    'Cancel a pending reminder in this private Telegram chat by ID. Use list_reminders to find the ID; ask which one if ambiguous.',
                parameters: obj({ id: str() }),
                replay: 'safe',
                execute: async ({ id }, api, context) => {
                    const source = await actions.source(resolveKey(api.conversationId));
                    if (!source || source.dm)
                        throw new Error('Reminders are only available in private Telegram chats');
                    if (!reminderId.test(id)) throw new Error('Invalid reminder ID');
                    let canceledTaskId: TaskId | undefined;
                    const message = await api.commit(async (tx) => {
                        const doc = await tx.doc(PendingReminders, api.conversationId);
                        const pending = doc.reminders[id];
                        if (!pending || pending.started) return `No pending reminder ${id}.`;
                        canceledTaskId = pending.taskId;
                        delete doc.reminders[id];
                        return `Canceled reminder ${id}.`;
                    }, context);
                    if (canceledTaskId !== undefined && abortTask) {
                        await abortTask(canceledTaskId).catch(() => {});
                    }
                    return output(message);
                },
            }),
        ].map((tool) => ({ ...tool, callers: ['tools'] })),
    });
}
