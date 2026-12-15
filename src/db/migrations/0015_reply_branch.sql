CREATE INDEX events_chat_topic_reply_idx
ON events (chat_id, topic_id, (payload->'reply_to_message'->>'message_id'), id)
WHERE kind IN ('message', 'bot_message') AND (payload->'reply_to_message'->>'message_id') IS NOT NULL;
