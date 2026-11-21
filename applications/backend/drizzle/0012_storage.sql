CREATE TABLE "gchat_storage_encryption_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"namespace" text NOT NULL,
	"fingerprint" "bytea" NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "gchat_storage_key_fingerprint" UNIQUE("fingerprint"),
	CONSTRAINT "gchat_storage_key_id" CHECK ("gchat_storage_encryption_keys"."id" ~ '^[a-zA-Z0-9_-]{1,64}$'),
	CONSTRAINT "gchat_storage_key_namespace" CHECK ("gchat_storage_encryption_keys"."namespace" ~ '^[a-z][a-z0-9-]{0,47}$'),
	CONSTRAINT "gchat_storage_key_fingerprint_size" CHECK (octet_length("gchat_storage_encryption_keys"."fingerprint") = 32),
	CONSTRAINT "gchat_storage_key_attempts" CHECK ("gchat_storage_encryption_keys"."attempts" between 0 and 16777216)
);
--> statement-breakpoint
CREATE TABLE "gchat_storage_files" (
	"namespace" text NOT NULL,
	"feature_key" text NOT NULL,
	"id" uuid NOT NULL,
	"state" text NOT NULL,
	"size" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"encryption_key_id" text,
	CONSTRAINT "gchat_storage_files_namespace_feature_key_id_pk" PRIMARY KEY("namespace","feature_key","id"),
	CONSTRAINT "gchat_storage_file_namespace" CHECK ("gchat_storage_files"."namespace" ~ '^[a-z][a-z0-9-]{0,47}$'),
	CONSTRAINT "gchat_storage_file_feature" CHECK ("gchat_storage_files"."feature_key" ~ '^[a-z][a-z0-9-]{0,47}$'),
	CONSTRAINT "gchat_storage_file_state" CHECK ("gchat_storage_files"."state" in ('uploading', 'staged', 'active', 'deleting', 'deleted')),
	CONSTRAINT "gchat_storage_file_size" CHECK ("gchat_storage_files"."size" between 0 and 26214400),
	CONSTRAINT "gchat_storage_file_lease" CHECK (("gchat_storage_files"."lease_token" is null) = ("gchat_storage_files"."lease_until" is null)),
	CONSTRAINT "gchat_storage_file_expiry" CHECK (("gchat_storage_files"."state" in ('uploading', 'staged') and "gchat_storage_files"."expires_at" is not null) or ("gchat_storage_files"."state" in ('active', 'deleting', 'deleted') and "gchat_storage_files"."expires_at" is null)),
	CONSTRAINT "gchat_storage_file_key" CHECK ("gchat_storage_files"."state" not in ('staged', 'active') or "gchat_storage_files"."encryption_key_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "gchat_storage_files" ADD CONSTRAINT "gchat_storage_files_encryption_key_id_gchat_storage_encryption_keys_id_fk" FOREIGN KEY ("encryption_key_id") REFERENCES "public"."gchat_storage_encryption_keys"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gchat_storage_file_cleanup" ON "gchat_storage_files" USING btree ("namespace","state","expires_at");