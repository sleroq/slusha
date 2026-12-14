CREATE TABLE pending_chat_replies (
    chat_id bigint NOT NULL,
    topic_id bigint NOT NULL,
    trigger_event_id bigint NOT NULL,
    event_id bigint NOT NULL,
    reason text NOT NULL,
    due_at timestamp with time zone NOT NULL,
    PRIMARY KEY (chat_id, topic_id)
);
--> statement-breakpoint
CREATE INDEX pending_chat_replies_due_at_idx ON pending_chat_replies (due_at);
