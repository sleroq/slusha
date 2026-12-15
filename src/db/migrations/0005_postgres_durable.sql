CREATE TABLE "workspaces" ("chat_id" bigint PRIMARY KEY NOT NULL, "snapshot" bytea NOT NULL, "updated_at" timestamp with time zone DEFAULT now() NOT NULL);
--> statement-breakpoint
CREATE TABLE "pi_metadata" ("singleton" integer PRIMARY KEY NOT NULL CHECK ("singleton" = 1), "next_id" bigint NOT NULL, "next_seq" bigint NOT NULL);
--> statement-breakpoint
INSERT INTO "pi_metadata" ("singleton", "next_id", "next_seq") VALUES (1, 2, 1) ON CONFLICT ("singleton") DO NOTHING;
--> statement-breakpoint
CREATE TABLE "pi_record_ids" ("id" bigint PRIMARY KEY NOT NULL, "record_type" text NOT NULL CHECK ("record_type" IN ('conversation', 'entry', 'task', 'submission', 'document')));
--> statement-breakpoint
CREATE TABLE "pi_conversations" ("id" bigint PRIMARY KEY NOT NULL, "owner_conversation_id" bigint, "owner_task_id" bigint, "record" text NOT NULL);
--> statement-breakpoint
CREATE INDEX "pi_conversations_by_owner_conversation" ON "pi_conversations" ("owner_conversation_id", "id");
--> statement-breakpoint
CREATE INDEX "pi_conversations_by_owner_task" ON "pi_conversations" ("owner_task_id", "id");
--> statement-breakpoint
CREATE TABLE "pi_entries" ("id" bigint PRIMARY KEY NOT NULL, "conversation_id" bigint NOT NULL, "head" bigint, "commit_seq" bigint NOT NULL, "record" text NOT NULL);
--> statement-breakpoint
CREATE INDEX "pi_entries_by_conversation" ON "pi_entries" ("conversation_id", "id" DESC);
--> statement-breakpoint
CREATE INDEX "pi_entry_heads_by_conversation" ON "pi_entries" ("conversation_id", "id" DESC) WHERE "head" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "pi_tasks" ("id" bigint PRIMARY KEY NOT NULL, "conversation_id" bigint NOT NULL, "kind" text NOT NULL, "status" text NOT NULL CHECK ("status" IN ('pending', 'running', 'waiting', 'sleeping', 'completing', 'terminal')), "abort_requested" boolean NOT NULL, "background" boolean NOT NULL, "record" text NOT NULL);
--> statement-breakpoint
CREATE INDEX "pi_tasks_by_status" ON "pi_tasks" ("status", "id");
--> statement-breakpoint
CREATE INDEX "pi_tasks_by_conversation" ON "pi_tasks" ("conversation_id", "id");
--> statement-breakpoint
CREATE INDEX "pi_tasks_by_kind" ON "pi_tasks" ("kind", "id");
--> statement-breakpoint
CREATE INDEX "pi_tasks_by_abort_requested" ON "pi_tasks" ("abort_requested", "id");
--> statement-breakpoint
CREATE INDEX "pi_tasks_by_background" ON "pi_tasks" ("background", "id");
--> statement-breakpoint
CREATE TABLE "pi_submissions" ("id" bigint PRIMARY KEY NOT NULL, "conversation_id" bigint NOT NULL, "request_id" text, "status" text NOT NULL CHECK ("status" IN ('queued', 'placed', 'done', 'unanswered')), "record" text NOT NULL);
--> statement-breakpoint
CREATE INDEX "pi_submissions_by_request" ON "pi_submissions" ("conversation_id", "request_id");
--> statement-breakpoint
CREATE INDEX "pi_submissions_by_conversation" ON "pi_submissions" ("conversation_id", "id");
--> statement-breakpoint
CREATE INDEX "pi_submissions_by_status" ON "pi_submissions" ("status", "id");
--> statement-breakpoint
CREATE TABLE "pi_documents" ("id" bigint PRIMARY KEY NOT NULL, "kind" text NOT NULL, "family" boolean NOT NULL, "key_value" text NOT NULL, "scope_kind" text NOT NULL CHECK ("scope_kind" IN ('session', 'conversation', 'task')), "owner_id" bigint NOT NULL, "created_at" bigint NOT NULL, "retired_at" bigint, "record" text NOT NULL);
--> statement-breakpoint
CREATE INDEX "pi_documents_by_address" ON "pi_documents" ("kind", "scope_kind", "owner_id", "family", "key_value", "created_at" DESC, "retired_at");
--> statement-breakpoint
CREATE INDEX "pi_documents_by_scope" ON "pi_documents" ("scope_kind", "owner_id", "id");
--> statement-breakpoint
CREATE INDEX "pi_documents_by_scope_kind" ON "pi_documents" ("scope_kind", "owner_id", "kind", "id");
--> statement-breakpoint
CREATE TABLE "pi_document_revisions" ("document_id" bigint NOT NULL, "seq" bigint NOT NULL, "kind" text NOT NULL CHECK ("kind" IN ('base', 'delta')), "version" integer NOT NULL, "content" text NOT NULL, PRIMARY KEY ("document_id", "seq"));
--> statement-breakpoint
CREATE INDEX "pi_document_revisions_by_kind" ON "pi_document_revisions" ("document_id", "kind", "seq" DESC);
