ALTER TABLE "emails" DROP CONSTRAINT "emails_style_version_known";--> statement-breakpoint
ALTER TABLE "emails" ADD CONSTRAINT "emails_style_version_known" CHECK ("style_version" IN ('v1', 'v2', 'v3'));
