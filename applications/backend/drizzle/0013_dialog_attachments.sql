CREATE TABLE "gchat_dialog_attachment_refs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"message_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"file_id" uuid NOT NULL,
	"manifest_id" uuid NOT NULL,
	CONSTRAINT "gchat_dialog_attachment_position" UNIQUE("message_id","ordinal"),
	CONSTRAINT "gchat_dialog_attachment_ordinal" CHECK ("gchat_dialog_attachment_refs"."ordinal" between 0 and 9)
);
--> statement-breakpoint
CREATE TABLE "gchat_dialog_upload_objects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"upload_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"role" text NOT NULL,
	"cleanup_requested" boolean DEFAULT false NOT NULL,
	CONSTRAINT "gchat_dialog_upload_object_attempt" CHECK ("gchat_dialog_upload_objects"."attempt" > 0),
	CONSTRAINT "gchat_dialog_upload_object_role" CHECK ("gchat_dialog_upload_objects"."role" in ('block','manifest'))
);
--> statement-breakpoint
CREATE TABLE "gchat_dialog_uploads" (
	"id" uuid PRIMARY KEY NOT NULL,
	"dialog_id" uuid NOT NULL,
	"sender_id" uuid NOT NULL,
	"client_message_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	"state" text NOT NULL,
	"message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gchat_dialog_upload_client" UNIQUE("dialog_id","sender_id","client_message_id"),
	CONSTRAINT "gchat_dialog_upload_state" CHECK ("gchat_dialog_uploads"."state" in ('receiving','staging','committed','abandoned')),
	CONSTRAINT "gchat_dialog_upload_attempt" CHECK ("gchat_dialog_uploads"."attempt" > 0),
	CONSTRAINT "gchat_dialog_upload_committed" CHECK ("gchat_dialog_uploads"."state" <> 'committed' or "gchat_dialog_uploads"."message_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "gchat_dialog_messages" DROP CONSTRAINT "gchat_dialog_message_version";--> statement-breakpoint
ALTER TABLE "gchat_dialog_messages" DROP CONSTRAINT "gchat_dialog_message_reaction_state";--> statement-breakpoint
ALTER TABLE "gchat_dialog_attachment_refs" ADD CONSTRAINT "gchat_dialog_attachment_refs_message_id_gchat_dialog_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."gchat_dialog_messages"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gchat_dialog_upload_objects" ADD CONSTRAINT "gchat_dialog_upload_objects_upload_id_gchat_dialog_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."gchat_dialog_uploads"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gchat_dialog_uploads" ADD CONSTRAINT "gchat_dialog_uploads_dialog_id_gchat_dialogs_id_fk" FOREIGN KEY ("dialog_id") REFERENCES "public"."gchat_dialogs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gchat_dialog_uploads" ADD CONSTRAINT "gchat_dialog_uploads_sender_id_gchat_users_id_fk" FOREIGN KEY ("sender_id") REFERENCES "public"."gchat_users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gchat_dialog_uploads" ADD CONSTRAINT "gchat_dialog_uploads_message_id_gchat_dialog_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."gchat_dialog_messages"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gchat_dialog_upload_object_owner" ON "gchat_dialog_upload_objects" USING btree ("upload_id","attempt");--> statement-breakpoint
CREATE UNIQUE INDEX "gchat_dialog_upload_sender_active" ON "gchat_dialog_uploads" USING btree ("sender_id") WHERE "gchat_dialog_uploads"."state" in ('receiving','staging');--> statement-breakpoint
CREATE INDEX "gchat_dialog_upload_expiry" ON "gchat_dialog_uploads" USING btree ("state","lease_until");--> statement-breakpoint
ALTER TABLE "gchat_dialog_messages" ADD CONSTRAINT "gchat_dialog_message_version" CHECK ("gchat_dialog_messages"."encryption_version" in (1,2,3,4,5) and ("gchat_dialog_messages"."encryption_version" <> 1 or "gchat_dialog_messages"."version" = 1));--> statement-breakpoint
ALTER TABLE "gchat_dialog_messages" ADD CONSTRAINT "gchat_dialog_message_reaction_state" CHECK ("gchat_dialog_messages"."reaction_version" between 0 and 9007199254740991 and "gchat_dialog_messages"."reaction_sequence" between 0 and 9007199254740991 and (("gchat_dialog_messages"."reaction_version"=0 and "gchat_dialog_messages"."reaction_sequence"=0) or ("gchat_dialog_messages"."reaction_version">0 and "gchat_dialog_messages"."reaction_sequence">0)) and ("gchat_dialog_messages"."encryption_version" in (3,4,5) or "gchat_dialog_messages"."reaction_version"=0));