-- MANUAL (Nitesh): QOS-220/QOS-221/QOS-222 Payments service pilot. Apply with
-- the admin connection after 0066 and BEFORE deploying the matching web/API
-- image. Journal `when` is 1794000000000 (after 0066's 1793900000000).
-- Additive only. Every existing payment attempt becomes processing_owner
-- 'legacy_qos' through the column default, so its Stripe callback, status
-- lookup and any later refund stay with QOS. The default also keeps the
-- currently deployed image working while this migration is applied ahead of
-- the new image: its inserts are legacy attempts.
-- The single backfill gives each existing attempt a stable obligation key
-- ('qos-legacy:' || public_id). public_id is already unique per tenant, so the
-- new unique (tenant_id, business_payment_key) constraint cannot collide.
-- A Payments-service attempt must carry its business key, merchant mapping and
-- idempotency key before the Payments call, and never a QOS Stripe session
-- reference, so the legacy Stripe webhook and session lookup cannot match it.
-- At most one unresolved Payments-service attempt may exist per quote; the
-- application also locks the quote row so a legacy and a service attempt
-- cannot both be unresolved for one quote.

ALTER TABLE "qos"."storefront_checkout_payment_attempts" ADD COLUMN IF NOT EXISTS "processing_owner" text DEFAULT 'legacy_qos' NOT NULL;--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_payment_attempts" ADD COLUMN IF NOT EXISTS "business_payment_key" text;--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_payment_attempts" ADD COLUMN IF NOT EXISTS "payments_merchant_key" text;--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_payment_attempts" ADD COLUMN IF NOT EXISTS "payments_merchant_reference" text;--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_payment_attempts" ADD COLUMN IF NOT EXISTS "payments_idempotency_key" text;--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_payment_attempts" ADD COLUMN IF NOT EXISTS "payments_payment_id" uuid;--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_payment_attempts" ADD COLUMN IF NOT EXISTS "payments_status" text;--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_payment_attempts" ADD COLUMN IF NOT EXISTS "payments_correlated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_payment_attempts" ADD COLUMN IF NOT EXISTS "needs_reconciliation" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "qos"."storefront_checkout_payment_attempts" SET "business_payment_key" = 'qos-legacy:' || "public_id" WHERE "business_payment_key" IS NULL;--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_payment_attempts" ADD CONSTRAINT "storefront_checkout_payment_attempts_processing_owner_check" CHECK ("processing_owner" IN ('legacy_qos', 'payments_service'));--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_payment_attempts" ADD CONSTRAINT "storefront_checkout_payment_attempts_service_fields_check" CHECK ("processing_owner" <> 'payments_service' OR ("business_payment_key" IS NOT NULL AND "payments_merchant_key" IS NOT NULL AND "payments_merchant_reference" IS NOT NULL AND "payments_idempotency_key" IS NOT NULL AND "provider_reference" IS NULL));--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_payment_attempts" ADD CONSTRAINT "storefront_checkout_payment_attempts_payments_id_owner_check" CHECK ("payments_payment_id" IS NULL OR "processing_owner" = 'payments_service');--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_payment_attempts" ADD CONSTRAINT "storefront_checkout_payment_attempts_business_key_unique" UNIQUE ("tenant_id", "business_payment_key");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "storefront_checkout_payment_attempts_payments_payment_id_unique" ON "qos"."storefront_checkout_payment_attempts" USING btree ("payments_payment_id") WHERE payments_payment_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "storefront_checkout_payment_attempts_service_open_quote_unique" ON "qos"."storefront_checkout_payment_attempts" USING btree ("tenant_id", "quote_id") WHERE processing_owner = 'payments_service' AND status IN ('pending', 'provider_handoff', 'unknown');--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_provider_events" ADD COLUMN IF NOT EXISTS "payments_payment_id" uuid;--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_provider_events" ADD COLUMN IF NOT EXISTS "payments_merchant_key" text;--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_provider_events" ADD COLUMN IF NOT EXISTS "body_sha256" text;--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_provider_events" ADD COLUMN IF NOT EXISTS "occurred_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "storefront_checkout_provider_events_payments_payment_idx" ON "qos"."storefront_checkout_provider_events" USING btree ("tenant_id", "payments_payment_id");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "qos"."storefront_checkout_payment_refunds" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL,
  "payment_attempt_id" uuid NOT NULL,
  "public_id" text NOT NULL,
  "processing_owner" text NOT NULL,
  "operation_id" text NOT NULL,
  "request_hash" text NOT NULL,
  "amount_minor" integer NOT NULL,
  "currency" char(3) NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "provider_refund_reference" text,
  "failure_reason" text,
  "reversed_at" timestamp with time zone,
  "requested_by_subject" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "storefront_checkout_payment_refunds_processing_owner_check" CHECK ("processing_owner" IN ('legacy_qos', 'payments_service')),
  CONSTRAINT "storefront_checkout_payment_refunds_status_check" CHECK ("status" IN ('pending', 'submitted', 'succeeded', 'failed', 'unknown', 'not_submitted')),
  CONSTRAINT "storefront_checkout_payment_refunds_amount_check" CHECK ("amount_minor" > 0),
  CONSTRAINT "storefront_checkout_payment_refunds_currency_check" CHECK ("currency" = 'AED'),
  CONSTRAINT "storefront_checkout_payment_refunds_reversed_check" CHECK ("reversed_at" IS NULL OR "status" = 'failed'),
  CONSTRAINT "storefront_checkout_payment_refunds_tenant_public_id_unique" UNIQUE ("tenant_id", "public_id"),
  CONSTRAINT "storefront_checkout_payment_refunds_tenant_operation_unique" UNIQUE ("tenant_id", "operation_id"),
  CONSTRAINT "storefront_checkout_payment_refunds_attempt_fk" FOREIGN KEY ("tenant_id", "payment_attempt_id") REFERENCES "qos"."storefront_checkout_payment_attempts"("tenant_id", "id") ON DELETE restrict ON UPDATE no action
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "storefront_checkout_payment_refunds_attempt_idx" ON "qos"."storefront_checkout_payment_refunds" USING btree ("tenant_id", "payment_attempt_id");--> statement-breakpoint
REVOKE ALL ON TABLE "qos"."storefront_checkout_payment_refunds" FROM qos_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "qos"."storefront_checkout_payment_refunds" TO qos_app;--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_payment_refunds" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "qos"."storefront_checkout_payment_refunds" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "storefront_checkout_payment_refunds_tenant_isolation" ON "qos"."storefront_checkout_payment_refunds"
  FOR ALL
  USING (tenant_id = nullif(current_setting('qos.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('qos.current_tenant_id', true), '')::uuid);
