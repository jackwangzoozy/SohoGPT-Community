CREATE TABLE "tool_confirmations" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"call_id" text NOT NULL,
	"tool" text NOT NULL,
	"args" text DEFAULT '{}' NOT NULL,
	"risk" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_tool_confirm_call" ON "tool_confirmations" USING btree ("user_id","call_id");--> statement-breakpoint
ALTER TABLE "tool_confirmations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tool_confirmations_tenant_isolation" ON "tool_confirmations" FOR ALL TO sohobot_app
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "tool_confirmations" TO sohobot_app;
