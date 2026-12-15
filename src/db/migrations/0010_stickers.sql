CREATE TABLE "stickers" (
	"file_unique_id" text PRIMARY KEY NOT NULL,
	"file_id" text NOT NULL,
	"thumbnail_file_id" text,
	"ref" text UNIQUE,
	"emoji" text,
	"set_name" text,
	"kind" text NOT NULL,
	"description" text,
	"description_attempts" integer DEFAULT 0 NOT NULL,
	"builtin" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chat_stickers" (
	"chat_id" bigint NOT NULL,
	"file_unique_id" text NOT NULL,
	"use_count" integer DEFAULT 0 NOT NULL,
	"like_count" integer DEFAULT 0 NOT NULL,
	"bot_sent_count" integer DEFAULT 0 NOT NULL,
	"bot_like_count" integer DEFAULT 0 NOT NULL,
	"bot_unliked_streak" integer DEFAULT 0 NOT NULL,
	"first_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_liked_at" timestamp with time zone,
	"last_bot_sent_at" timestamp with time zone,
	CONSTRAINT "chat_stickers_chat_id_file_unique_id_pk" PRIMARY KEY("chat_id","file_unique_id"),
	CONSTRAINT "chat_stickers_file_unique_id_stickers_file_unique_id_fk" FOREIGN KEY ("file_unique_id") REFERENCES "stickers"("file_unique_id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX "chat_stickers_chat_idx" ON "chat_stickers" USING btree ("chat_id");
