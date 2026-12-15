DROP TABLE summaries;
--> statement-breakpoint
ALTER TABLE events DROP COLUMN search_text;
--> statement-breakpoint
ALTER TABLE events ADD COLUMN search_text text GENERATED ALWAYS AS (
    btrim(
        coalesce(payload->>'text', '') || ' ' ||
        coalesce(payload->>'caption', '') || ' ' ||
        coalesce(payload->>'telegramSummary', '') || ' ' ||
        coalesce(payload->'message'->>'telegramSummary', '') || ' ' ||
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

--> statement-breakpoint
CREATE INDEX events_chat_message_idx ON events (chat_id, message_id);
--> statement-breakpoint
CREATE INDEX events_hidden_idx ON events (chat_id, topic_id, id) WHERE opted_out AND NOT released;
--> statement-breakpoint
CREATE INDEX chat_members_user_idx ON chat_members (user_id);
--> statement-breakpoint
CREATE INDEX updates_status_received_idx ON updates (status, received_at);
--> statement-breakpoint
CREATE INDEX stickers_builtin_idx ON stickers (builtin);
--> statement-breakpoint
DO $$ BEGIN
    IF to_regclass('pi_tasks') IS NOT NULL THEN
        ALTER TABLE pi_tasks ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
        CREATE INDEX IF NOT EXISTS pi_tasks_active_idx ON pi_tasks (conversation_id, id) WHERE status <> 'terminal';
        CREATE INDEX IF NOT EXISTS pi_tasks_abort_pending_idx ON pi_tasks (id) WHERE abort_requested AND status <> 'terminal';
    END IF;
    IF to_regclass('pi_submissions') IS NOT NULL THEN
        ALTER TABLE pi_submissions ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
    END IF;
END $$;
--> statement-breakpoint
UPDATE events SET topic_id = message_id
WHERE topic_id = 0 AND message_id IS NOT NULL AND kind IN ('message', 'edit')
AND (payload->>'is_automatic_forward' = 'true' OR payload->'message'->>'is_automatic_forward' = 'true');
--> statement-breakpoint
WITH moved AS (
    DELETE FROM usage u USING business_chats b, business_connections c
    WHERE u.account_type = 'chat' AND u.account_id = b.chat_id AND c.id = b.business_connection_id
    RETURNING c.user_chat_id AS owner_id, u.week_start, u.input_tokens, u.output_tokens, u.cache_read_tokens
)
INSERT INTO usage (account_type, account_id, week_start, input_tokens, output_tokens, cache_read_tokens)
SELECT 'chat', owner_id, week_start, sum(input_tokens), sum(output_tokens), sum(cache_read_tokens)
FROM moved GROUP BY owner_id, week_start
ON CONFLICT (account_type, account_id, week_start) DO UPDATE SET
    input_tokens = usage.input_tokens + EXCLUDED.input_tokens,
    output_tokens = usage.output_tokens + EXCLUDED.output_tokens,
    cache_read_tokens = usage.cache_read_tokens + EXCLUDED.cache_read_tokens;
