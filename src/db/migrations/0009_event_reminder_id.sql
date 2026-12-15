ALTER TABLE "events" ADD COLUMN "reminder_id" text;
--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_reminder_id_unique" UNIQUE("reminder_id");
