CREATE TABLE chat_runs (
 id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
 status text NOT NULL DEFAULT 'running' CHECK(status IN ('running','done','stopped','failed')),
 stop_requested boolean NOT NULL DEFAULT false, detail text NOT NULL DEFAULT '',
 started_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX chat_runs_conv ON chat_runs(conversation_id,started_at DESC);
--> statement-breakpoint
CREATE TABLE chat_call_progress (
 id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 run_id text NOT NULL REFERENCES chat_runs(id) ON DELETE CASCADE,
 snapshot jsonb NOT NULL, started_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX chat_progress_run ON chat_call_progress(run_id,started_at DESC);
--> statement-breakpoint
ALTER TABLE chat_runs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE chat_call_progress ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY chat_runs_owner ON chat_runs TO sohobot_app USING (user_id=current_setting('app.user_id',true)) WITH CHECK (user_id=current_setting('app.user_id',true));
--> statement-breakpoint
CREATE POLICY chat_call_owner ON chat_call_progress TO sohobot_app USING (user_id=current_setting('app.user_id',true)) WITH CHECK (user_id=current_setting('app.user_id',true));
--> statement-breakpoint
GRANT SELECT,INSERT,UPDATE,DELETE ON chat_runs, chat_call_progress TO sohobot_app;
