CREATE TABLE "payment_notifications" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"event_id" text NOT NULL,
	"order_id" text DEFAULT '' NOT NULL,
	"provider_trade_no" text DEFAULT '' NOT NULL,
	"amount_cents" integer,
	"trade_state" text DEFAULT '' NOT NULL,
	"result" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"body_sha256" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "provider_trade_no" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "paid_amount_cents" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "code_url" text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_payment_notifications_event" ON "payment_notifications" USING btree ("provider","event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_orders_provider_trade" ON "orders" USING btree ("method","provider_trade_no") WHERE "orders"."provider_trade_no" <> '';--> statement-breakpoint
-- 支付回调流水是系统表：租户角色无任何权限
REVOKE ALL ON "payment_notifications" FROM sohobot_app;
