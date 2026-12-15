ALTER TABLE "reply_traces"
    DROP CONSTRAINT "reply_traces_pkey",
    DROP COLUMN "topic_id",
    ADD PRIMARY KEY ("chat_id", "message_id");
