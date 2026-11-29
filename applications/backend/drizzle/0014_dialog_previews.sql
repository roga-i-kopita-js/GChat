CREATE TABLE "gchat_dialog_previews" (
	"file_id" uuid PRIMARY KEY NOT NULL,
	"manifest_id" uuid NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"lease_token" uuid,
	"descriptor_id" uuid,
	CONSTRAINT "gchat_dialog_preview_state" CHECK ("gchat_dialog_previews"."state" in ('pending','processing','ready','unsupported','failed')),
	CONSTRAINT "gchat_dialog_preview_attempts" CHECK ("gchat_dialog_previews"."attempts" between 0 and 3),
	CONSTRAINT "gchat_dialog_preview_ready" CHECK ("gchat_dialog_previews"."state" <> 'ready' or "gchat_dialog_previews"."descriptor_id" is not null)
);
--> statement-breakpoint
CREATE INDEX "gchat_dialog_preview_queue" ON "gchat_dialog_previews" USING btree ("state","available_at","lease_until");