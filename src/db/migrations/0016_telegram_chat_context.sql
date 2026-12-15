ALTER TABLE chats ADD COLUMN telegram_context text;
--> statement-breakpoint
ALTER TABLE chats ADD COLUMN telegram_context_checked_at timestamp with time zone;
