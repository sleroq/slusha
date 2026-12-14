ALTER TABLE "business_chats"
	ADD COLUMN "pending_reply_event_id" bigint REFERENCES "events"("id") ON DELETE SET NULL,
	ADD COLUMN "pending_reply_at" timestamp with time zone,
	ADD COLUMN "secretary_active_until" timestamp with time zone;
--> statement-breakpoint
CREATE INDEX "business_chats_pending_reply_idx" ON "business_chats" ("pending_reply_at")
	WHERE "pending_reply_event_id" IS NOT NULL;
