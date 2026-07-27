CREATE TABLE "notification_preferences" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" text NOT NULL,
	"member_id" text NOT NULL,
	"notify_post_published" boolean DEFAULT true NOT NULL,
	"notify_post_failed" boolean DEFAULT true NOT NULL,
	"notify_account_disconnected" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_preferences_org_member_key" UNIQUE("org_id","member_id")
);
--> statement-breakpoint
CREATE INDEX "notification_preferences_org_idx" ON "notification_preferences" ("org_id");--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_member_id_member_id_fkey" FOREIGN KEY ("member_id") REFERENCES "member"("id") ON DELETE CASCADE;