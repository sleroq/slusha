ALTER TABLE events ADD COLUMN IF NOT EXISTS search_text text GENERATED ALWAYS AS (
    btrim(
        coalesce(payload->>'text', '') || ' ' ||
        coalesce(payload->>'caption', '') || ' ' ||
        coalesce(payload->>'before', '') || ' ' ||
        coalesce(payload->'message'->>'text', '') || ' ' ||
        coalesce(payload->'message'->>'caption', '') || ' ' ||
        coalesce(payload->'from'->>'first_name', '') || ' ' ||
        coalesce(payload->'from'->>'username', '') || ' ' ||
        coalesce(payload->'sender_chat'->>'title', '') || ' ' ||
        coalesce(payload->'message'->'from'->>'first_name', '') || ' ' ||
        coalesce(payload->'message'->'from'->>'username', '') || ' ' ||
        coalesce(payload->'user'->>'first_name', '') || ' ' ||
        coalesce(payload->'user'->>'username', '')
    )
) STORED;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS events_chat_topic_message_idx ON events (chat_id, topic_id, message_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS events_chat_topic_occurred_idx ON events (chat_id, topic_id, occurred_at);
--> statement-breakpoint
DO $$
DECLARE
    trgm_schema text;
BEGIN
    BEGIN
        CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public;
    EXCEPTION
        WHEN duplicate_object OR unique_violation OR insufficient_privilege OR undefined_file THEN
            NULL;
    END;
    SELECT n.nspname INTO trgm_schema
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'pg_trgm';
    IF trgm_schema IS NOT NULL THEN
        EXECUTE format(
            'CREATE INDEX IF NOT EXISTS events_search_text_trgm_idx ON events USING gin (search_text %I.gin_trgm_ops)',
            trgm_schema
        );
    END IF;
END $$;
