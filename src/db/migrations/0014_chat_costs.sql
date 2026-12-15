-- Existing sessions need a baseline before their cumulative cost can be counted.
ALTER TABLE conversations ADD COLUMN accounted_cost_usd double precision;
--> statement-breakpoint
ALTER TABLE conversations ALTER COLUMN accounted_cost_usd SET DEFAULT 0;
--> statement-breakpoint
CREATE TABLE chat_costs (
    chat_id bigint NOT NULL,
    week_start date NOT NULL,
    cost_usd double precision NOT NULL,
    PRIMARY KEY (chat_id, week_start)
);
--> statement-breakpoint
CREATE INDEX events_chat_occurred_idx ON events (chat_id, occurred_at);
