import type { Chat, ChatMember, Update } from 'grammy/types';

export function membershipSendBlocked(member: ChatMember): boolean {
    if (member.status === 'left' || member.status === 'kicked') return true;
    if (member.status === 'restricted') return !member.is_member || !member.can_send_messages;
    return false;
}
import { z } from 'zod';

const user = z.object({ first_name: z.string(), last_name: z.string().optional() });
const ref = z.object({ message_id: z.number() });
const empty = z.object({}).transform((): object => ({}));
const pollOption = z.object({ poll_message: ref.optional(), option_text: z.string() });
const suggestedPost = z.object({ suggested_post_message: ref.optional() });

function displayName(user: { first_name: string; last_name?: string }) {
    return JSON.stringify([user.first_name, user.last_name].filter(Boolean).join(' '));
}

export const serviceFields = z.object({
    new_chat_members: z.array(user).optional(),
    left_chat_member: user.optional(),
    new_chat_title: z.string().optional(),
    new_chat_photo: z.array(empty).optional(),
    delete_chat_photo: z.boolean().optional(),
    group_chat_created: z.boolean().optional(),
    supergroup_chat_created: z.boolean().optional(),
    channel_chat_created: z.boolean().optional(),
    migrate_to_chat_id: z.number().optional(),
    migrate_from_chat_id: z.number().optional(),
    pinned_message: ref.optional(),
    message_auto_delete_timer_changed: z
        .object({ message_auto_delete_time: z.number() })
        .optional(),
    forum_topic_created: z.object({ name: z.string() }).optional(),
    forum_topic_edited: z
        .object({ name: z.string().optional(), icon_custom_emoji_id: z.string().optional() })
        .optional(),
    forum_topic_closed: empty.optional(),
    forum_topic_reopened: empty.optional(),
    general_forum_topic_hidden: empty.optional(),
    general_forum_topic_unhidden: empty.optional(),
    video_chat_scheduled: z.object({ start_date: z.number() }).optional(),
    video_chat_started: empty.optional(),
    video_chat_ended: z.object({ duration: z.number() }).optional(),
    video_chat_participants_invited: z.object({ users: z.array(user) }).optional(),
    boost_added: z.object({ boost_count: z.number() }).optional(),
    chat_background_set: empty.optional(),
    giveaway_created: z.object({ prize_star_count: z.number().optional() }).optional(),
    giveaway: z
        .object({
            winner_count: z.number(),
            winners_selection_date: z.number(),
            prize_description: z.string().optional(),
            prize_star_count: z.number().optional(),
        })
        .optional(),
    giveaway_winners: z
        .object({ giveaway_message_id: z.number(), winner_count: z.number() })
        .optional(),
    giveaway_completed: z
        .object({ winner_count: z.number(), giveaway_message: ref.optional() })
        .optional(),
    chat_owner_left: z.object({ new_owner: user.optional() }).optional(),
    chat_owner_changed: z.object({ new_owner: user }).optional(),
    checklist_tasks_done: z
        .object({
            checklist_message: ref.optional(),
            marked_as_done_task_ids: z.array(z.number()).optional(),
            marked_as_not_done_task_ids: z.array(z.number()).optional(),
        })
        .optional(),
    checklist_tasks_added: z
        .object({
            checklist_message: ref.optional(),
            tasks: z.array(z.object({ text: z.string() })),
        })
        .optional(),
    poll_option_added: pollOption.optional(),
    poll_option_deleted: pollOption.optional(),
    community_chat_added: empty.optional(),
    community_chat_removed: empty.optional(),
    community_chat_joined: empty.optional(),
    paid_message_price_changed: z.object({ paid_message_star_count: z.number() }).optional(),
    suggested_post_approved: suggestedPost.optional(),
    suggested_post_approval_failed: suggestedPost.optional(),
    suggested_post_declined: suggestedPost.optional(),
    suggested_post_paid: suggestedPost.optional(),
    suggested_post_refunded: suggestedPost.optional(),
    gift: empty.optional(),
    gift_upgrade_sent: empty.optional(),
    unique_gift: empty.optional(),
    successful_payment: empty.optional(),
    refunded_payment: empty.optional(),
    passport_data: empty.optional(),
    web_app_data: empty.optional(),
});

type ServiceMessage = z.infer<typeof serviceFields>;

export function describeServiceMessage(m: ServiceMessage): string {
    const events: string[] = [];
    function add(text: string) {
        events.push(`[Telegram service: ${text}]`);
    }
    function reference(message?: z.infer<typeof ref>) {
        return message ? ` m${message.message_id}` : '';
    }

    if (m.new_chat_members?.length)
        add(`members joined: ${m.new_chat_members.map(displayName).join(', ')}`);
    if (m.left_chat_member) add(`member left: ${displayName(m.left_chat_member)}`);
    if (m.new_chat_title !== undefined) add(`title changed to ${JSON.stringify(m.new_chat_title)}`);
    if (m.new_chat_photo) add('chat photo changed');
    if (m.delete_chat_photo) add('chat photo deleted');
    if (m.group_chat_created) add('group created');
    if (m.supergroup_chat_created) add('supergroup created');
    if (m.channel_chat_created) add('channel created');
    if (m.migrate_to_chat_id !== undefined) add(`migrated to chat ${m.migrate_to_chat_id}`);
    if (m.migrate_from_chat_id !== undefined) add(`migrated from chat ${m.migrate_from_chat_id}`);
    if (m.pinned_message) add(`pinned message${reference(m.pinned_message)}`);
    if (m.message_auto_delete_timer_changed)
        add(
            `auto-delete timer: ${m.message_auto_delete_timer_changed.message_auto_delete_time} seconds`,
        );

    if (m.forum_topic_created)
        add(`forum topic created: ${JSON.stringify(m.forum_topic_created.name)}`);
    if (m.forum_topic_edited)
        add(
            `forum topic edited${m.forum_topic_edited.name !== undefined ? `: ${JSON.stringify(m.forum_topic_edited.name)}` : ''}`,
        );
    if (m.forum_topic_closed) add('forum topic closed');
    if (m.forum_topic_reopened) add('forum topic reopened');
    if (m.general_forum_topic_hidden) add('general forum topic hidden');
    if (m.general_forum_topic_unhidden) add('general forum topic unhidden');
    if (m.video_chat_scheduled) add(`video chat scheduled at ${m.video_chat_scheduled.start_date}`);
    if (m.video_chat_started) add('video chat started');
    if (m.video_chat_ended) add(`video chat ended after ${m.video_chat_ended.duration} seconds`);
    if (m.video_chat_participants_invited)
        add(
            `video chat invited: ${m.video_chat_participants_invited.users.map(displayName).join(', ')}`,
        );
    if (m.boost_added) add(`chat boosted: ${m.boost_added.boost_count}`);
    if (m.chat_background_set) add('chat background changed');

    if (m.giveaway_created)
        add(
            `giveaway created${m.giveaway_created.prize_star_count !== undefined ? `: ${m.giveaway_created.prize_star_count} stars` : ''}`,
        );
    if (m.giveaway)
        add(`giveaway: ${JSON.stringify(serviceFields.shape.giveaway.parse(m.giveaway))}`);
    if (m.giveaway_winners)
        add(
            `giveaway m${m.giveaway_winners.giveaway_message_id}: ${m.giveaway_winners.winner_count} winners`,
        );
    if (m.giveaway_completed)
        add(
            `giveaway${reference(m.giveaway_completed.giveaway_message)} completed: ${m.giveaway_completed.winner_count} winners`,
        );
    if (m.chat_owner_left)
        add(
            `chat owner left${m.chat_owner_left.new_owner ? `; successor ${displayName(m.chat_owner_left.new_owner)}` : ''}`,
        );
    if (m.chat_owner_changed)
        add(`chat owner changed: ${displayName(m.chat_owner_changed.new_owner)}`);

    if (m.checklist_tasks_done)
        add(
            `checklist${reference(m.checklist_tasks_done.checklist_message)} tasks updated: ${JSON.stringify({ done: m.checklist_tasks_done.marked_as_done_task_ids, notDone: m.checklist_tasks_done.marked_as_not_done_task_ids })}`,
        );
    if (m.checklist_tasks_added)
        add(
            `checklist${reference(m.checklist_tasks_added.checklist_message)} tasks added: ${JSON.stringify(m.checklist_tasks_added.tasks.map((task) => task.text))}`,
        );
    if (m.poll_option_added)
        add(
            `poll${reference(m.poll_option_added.poll_message)} option added: ${JSON.stringify(m.poll_option_added.option_text)}`,
        );
    if (m.poll_option_deleted)
        add(
            `poll${reference(m.poll_option_deleted.poll_message)} option deleted: ${JSON.stringify(m.poll_option_deleted.option_text)}`,
        );

    if (m.community_chat_added) add('chat added to community');
    if (m.community_chat_removed) add('chat removed from community');
    if (m.community_chat_joined) add('community chat joined');
    if (m.paid_message_price_changed)
        add(
            `paid message price changed to ${m.paid_message_price_changed.paid_message_star_count} stars`,
        );
    const suggestedPostStatuses = {
        approved: m.suggested_post_approved,
        'approval failed': m.suggested_post_approval_failed,
        declined: m.suggested_post_declined,
        paid: m.suggested_post_paid,
        refunded: m.suggested_post_refunded,
    };
    for (const [status, post] of Object.entries(suggestedPostStatuses)) {
        if (post) add(`suggested post${reference(post.suggested_post_message)} ${status}`);
    }
    if (m.gift) add('gift sent');
    if (m.gift_upgrade_sent) add('gift upgrade sent');
    if (m.unique_gift) add('unique gift sent');
    if (m.successful_payment) add('payment completed');
    if (m.refunded_payment) add('payment refunded');
    if (m.passport_data) add('passport data received');
    if (m.web_app_data) add('Web App data received');
    return events.join('\n');
}

export const anonymousReactionPrefix = 'Anonymous reactions updated: ';

export function chatUpdate(
    update: Update,
): { chat: Chat; date: number; text: string; userId?: number; messageId?: number } | undefined {
    const member = update.chat_member ?? update.my_chat_member;
    if (member && member.chat.type !== 'private') {
        const old = member.old_chat_member;
        const current = member.new_chat_member;
        const oldStatus =
            old.status === 'restricted' ? `${old.status} (member: ${old.is_member})` : old.status;
        const newStatus =
            current.status === 'restricted'
                ? `${current.status} (member: ${current.is_member})`
                : current.status;
        if (oldStatus === newStatus) return undefined;
        return {
            chat: member.chat,
            date: member.date,
            userId: current.user.id,
            text: `Membership changed: ${displayName(current.user)} (${oldStatus} → ${newStatus})`,
        };
    }
    const reaction = update.message_reaction_count;
    if (reaction) {
        const counts = reaction.reactions.map(({ type, total_count }) => ({
            reaction:
                type.type === 'emoji' ? type.emoji : type.type === 'paid' ? 'paid' : 'custom emoji',
            count: total_count,
        }));
        return {
            chat: reaction.chat,
            date: reaction.date,
            messageId: reaction.message_id,
            text: `${anonymousReactionPrefix}${JSON.stringify(counts)}`,
        };
    }
    return undefined;
}
