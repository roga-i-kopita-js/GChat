ALTER TABLE "gchat_dialog_previews" ADD COLUMN "processor_version" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "gchat_dialog_previews" ALTER COLUMN "processor_version" SET DEFAULT 2;
