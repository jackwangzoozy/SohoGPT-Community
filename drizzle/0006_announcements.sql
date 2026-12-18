CREATE TABLE "announcement_dismissals" (
	"id" text PRIMARY KEY NOT NULL,
	"announcement_id" text NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "announcements" (
	"id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"level" text DEFAULT 'info' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_dismissals_unique" ON "announcement_dismissals" USING btree ("announcement_id","user_id");--> statement-breakpoint
CREATE INDEX "idx_announcements_active" ON "announcements" USING btree ("active","created_at");--> statement-breakpoint
ALTER TABLE "announcement_dismissals" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "announcement_dismissals_tenant_isolation" ON "announcement_dismissals" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "announcement_dismissals" TO sohobot_app;
--> statement-breakpoint
-- 公告是全局只读配置：租户角色只能读，增删改由运营直接在数据库里做
GRANT SELECT ON "announcements" TO sohobot_app;
