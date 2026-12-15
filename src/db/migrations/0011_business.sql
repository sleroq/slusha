CREATE SEQUENCE "business_chat_id_seq" START WITH -1000000000000000 INCREMENT BY -1 NO MINVALUE MAXVALUE -1000000000000000;
--> statement-breakpoint
CREATE TABLE "business_connections" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" bigint NOT NULL,
	"user_chat_id" bigint NOT NULL,
	"is_enabled" boolean NOT NULL,
	"can_reply" boolean DEFAULT false NOT NULL,
	"can_read_messages" boolean DEFAULT false NOT NULL,
	"rights" jsonb,
	"connected_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "business_chats" (
	"chat_id" bigint PRIMARY KEY DEFAULT nextval('business_chat_id_seq') NOT NULL,
	"business_connection_id" text NOT NULL,
	"owner_user_id" bigint NOT NULL,
	"peer_chat_id" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "business_chats_owner_peer_unique" UNIQUE("owner_user_id","peer_chat_id"),
	CONSTRAINT "business_chats_connection_fk" FOREIGN KEY ("business_connection_id") REFERENCES "business_connections"("id") ON DELETE restrict ON UPDATE no action
);
--> statement-breakpoint
ALTER SEQUENCE "business_chat_id_seq" OWNED BY "business_chats"."chat_id";
