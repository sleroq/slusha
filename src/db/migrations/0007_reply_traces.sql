CREATE TABLE "reply_traces" (
    "chat_id" bigint NOT NULL,
    "topic_id" bigint NOT NULL,
    "message_id" bigint NOT NULL,
    "trace_id" text NOT NULL,
    PRIMARY KEY ("chat_id", "topic_id", "message_id")
);
