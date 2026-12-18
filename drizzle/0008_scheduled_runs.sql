ALTER TABLE "scheduled_tasks" ADD COLUMN "preset" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduled_tasks" ADD COLUMN "description" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduled_tasks" ADD COLUMN "schedule_label" text DEFAULT '每天' NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduled_tasks" ADD COLUMN "scheduled_time" text DEFAULT '09:00' NOT NULL;--> statement-breakpoint
CREATE TABLE "scheduled_task_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"task_id" text NOT NULL,
	"slot" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone,
	"error" text DEFAULT '' NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_task_runs_slot" ON "scheduled_task_runs" USING btree ("task_id","slot");--> statement-breakpoint
CREATE INDEX "idx_task_runs_user" ON "scheduled_task_runs" USING btree ("user_id","created_at");--> statement-breakpoint
ALTER TABLE "scheduled_task_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "scheduled_task_runs_tenant_isolation" ON "scheduled_task_runs" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "scheduled_task_runs" TO sohobot_app;
