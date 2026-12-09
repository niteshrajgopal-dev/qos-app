-- MANUAL (Nitesh): QOS-243 tenant storefront payment settings. Apply with the
-- admin connection after 0067 and BEFORE deploying the matching API image.
-- Journal `when` is 1794100000000 (after 0067's 1794000000000).
-- Additive only: one new tenant-isolated table, no backfill and no change to
-- any existing table. Until a tenant administrator publishes settings, every
-- storefront reads the built-in defaults (config_version 0), which match the
-- current Quotes and Azur checkout behaviour.
-- Operator routing (Payments merchant, processing owner, return URLs) is not
-- stored here; it stays in the server-side mapping and the API settings.
-- A published row is immutable: a trigger refuses any UPDATE of it, and
-- qos_app is not granted DELETE.

CREATE TABLE IF NOT EXISTS "qos"."storefront_payment_settings" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL,
  "storefront_id" uuid NOT NULL,
  "config_version" integer NOT NULL,
  "state" text DEFAULT 'draft' NOT NULL,
  "schema_version" integer DEFAULT 1 NOT NULL,
  "settings" jsonb NOT NULL,
  "draft_revision" integer DEFAULT 1 NOT NULL,
  "saved_by_subject" text NOT NULL,
  "published_by_subject" text,
  "published_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "storefront_payment_settings_state_check" CHECK ("state" IN ('draft', 'published')),
  CONSTRAINT "storefront_payment_settings_config_version_check" CHECK ("config_version" > 0),
  CONSTRAINT "storefront_payment_settings_draft_revision_check" CHECK ("draft_revision" > 0),
  CONSTRAINT "storefront_payment_settings_published_check" CHECK (("state" = 'published') = ("published_at" IS NOT NULL AND "published_by_subject" IS NOT NULL)),
  CONSTRAINT "storefront_payment_settings_version_unique" UNIQUE ("tenant_id", "storefront_id", "config_version"),
  CONSTRAINT "storefront_payment_settings_storefront_fk" FOREIGN KEY ("tenant_id", "storefront_id") REFERENCES "qos"."storefronts"("tenant_id", "id") ON DELETE restrict ON UPDATE no action
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "storefront_payment_settings_one_draft_unique" ON "qos"."storefront_payment_settings" USING btree ("tenant_id", "storefront_id") WHERE state = 'draft';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "storefront_payment_settings_tenant_id_idx" ON "qos"."storefront_payment_settings" USING btree ("tenant_id");--> statement-breakpoint
CREATE OR REPLACE FUNCTION "qos"."storefront_payment_settings_freeze_published"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state = 'published' THEN
    RAISE EXCEPTION 'published storefront payment settings are immutable';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "storefront_payment_settings_freeze_published" BEFORE UPDATE ON "qos"."storefront_payment_settings" FOR EACH ROW EXECUTE FUNCTION "qos"."storefront_payment_settings_freeze_published"();--> statement-breakpoint
REVOKE ALL ON TABLE "qos"."storefront_payment_settings" FROM qos_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "qos"."storefront_payment_settings" TO qos_app;--> statement-breakpoint
ALTER TABLE "qos"."storefront_payment_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "qos"."storefront_payment_settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "storefront_payment_settings_tenant_isolation" ON "qos"."storefront_payment_settings"
  FOR ALL
  USING (tenant_id = nullif(current_setting('qos.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('qos.current_tenant_id', true), '')::uuid);
