ALTER TABLE emails ADD COLUMN delivery_issue text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE emails ADD COLUMN delivery_revision integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE emails ADD COLUMN delivery_history jsonb NOT NULL DEFAULT '[]'::jsonb;
--> statement-breakpoint
ALTER TABLE emails ADD COLUMN deleted_at timestamptz;
--> statement-breakpoint
ALTER TABLE emails ADD CONSTRAINT ck_email_delivery_issue CHECK (delivery_issue IN ('', 'blocked', 'unknown', 'failed'));
--> statement-breakpoint
ALTER TABLE emails ADD CONSTRAINT ck_email_delivery_revision CHECK (delivery_revision >= 0);
--> statement-breakpoint
ALTER TABLE emails ADD CONSTRAINT ck_email_delivery_history CHECK (jsonb_typeof(delivery_history) = 'array');
--> statement-breakpoint
UPDATE emails SET delivery_issue = CASE WHEN status = 'sent' THEN 'failed' ELSE status END,
  delivery_revision = 1,
  delivery_history = jsonb_build_array(jsonb_build_object('action','migrated_problem','at',now(),'note','历史发送问题退回草稿，等待人工核对',
    'status',status,'issue',CASE WHEN status='sent' THEN 'failed' ELSE status END,'error',error,'scheduledAt',scheduled_at,'sendingAt',sending_at,'messageId',message_id)),
  status = 'draft', scheduled_at = NULL, manual_approved_at = NULL,
  error = CASE WHEN error <> '' THEN error ELSE '历史发送问题，请核对投递记录后处理' END
WHERE status IN ('unknown', 'blocked') OR (status = 'sent' AND error LIKE '退信：%');
