-- QOS-246. Apply manually before the API upgrade. No backfill, no route activation.
-- Keep the permanent inbox identity separate from the owner of NEW checkouts.
CREATE TABLE qos.storefront_payment_merchants (
  tenant_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  application_id uuid NOT NULL,
  merchant_id uuid NOT NULL,
  merchant_key text NOT NULL CHECK (merchant_key ~ '^[a-z][a-z0-9_-]{0,62}$'),
  merchant_reference text NOT NULL CHECK (length(merchant_reference) BETWEEN 1 AND 128),
  PRIMARY KEY (tenant_id, storefront_id),
  UNIQUE (application_id, merchant_id),
  UNIQUE (application_id, merchant_reference),
  UNIQUE (tenant_id, merchant_key),
  FOREIGN KEY (tenant_id, storefront_id) REFERENCES qos.storefronts (tenant_id, id) ON DELETE RESTRICT
);--> statement-breakpoint
CREATE TABLE qos.storefront_payment_routes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  route_version integer NOT NULL CHECK (route_version > 0),
  provider_account_id uuid NOT NULL,
  binding_version integer NOT NULL CHECK (binding_version > 0),
  processing_owner text NOT NULL CHECK (processing_owner IN ('payments_service','legacy_qos')),
  policy jsonb NOT NULL CHECK (jsonb_typeof(policy) = 'object'),
  published_by text NOT NULL CHECK (length(btrim(published_by)) BETWEEN 1 AND 128),
  published_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, storefront_id, route_version),
  UNIQUE (tenant_id, id, processing_owner),
  UNIQUE (tenant_id, id, provider_account_id),
  FOREIGN KEY (tenant_id, storefront_id) REFERENCES qos.storefront_payment_merchants (tenant_id, storefront_id) ON DELETE RESTRICT
);--> statement-breakpoint
REVOKE ALL ON qos.storefront_payment_merchants, qos.storefront_payment_routes FROM PUBLIC, qos_app;--> statement-breakpoint
GRANT SELECT ON qos.storefront_payment_merchants, qos.storefront_payment_routes TO qos_app;--> statement-breakpoint
ALTER TABLE qos.storefront_payment_merchants ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE qos.storefront_payment_merchants FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE qos.storefront_payment_routes ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE qos.storefront_payment_routes FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY payment_merchant_tenant ON qos.storefront_payment_merchants
  USING (tenant_id = nullif(current_setting('qos.current_tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY payment_route_tenant ON qos.storefront_payment_routes
  USING (tenant_id = nullif(current_setting('qos.current_tenant_id', true), '')::uuid);--> statement-breakpoint
-- The owner can resolve a signed merchant before setting the tenant context.
-- No cross-tenant table grant, provider account, reference or URL for the API.
CREATE POLICY payment_merchant_directory_owner ON qos.storefront_payment_merchants
  FOR SELECT TO CURRENT_USER USING (true);--> statement-breakpoint
CREATE FUNCTION qos.resolve_payment_merchant(p_application uuid, p_merchant uuid)
RETURNS TABLE (tenant_id uuid, merchant_key text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT m.tenant_id, m.merchant_key FROM qos.storefront_payment_merchants m
  WHERE m.application_id = p_application AND m.merchant_id = p_merchant
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION qos.resolve_payment_merchant(uuid, uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION qos.resolve_payment_merchant(uuid, uuid) TO qos_app;--> statement-breakpoint
CREATE FUNCTION qos.prevent_payment_route_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Payment routing history is immutable';
END;
$$;--> statement-breakpoint
CREATE TRIGGER freeze_payment_merchants BEFORE UPDATE OR DELETE ON qos.storefront_payment_merchants
  FOR EACH ROW EXECUTE FUNCTION qos.prevent_payment_route_rewrite();--> statement-breakpoint
CREATE TRIGGER freeze_payment_routes BEFORE UPDATE OR DELETE ON qos.storefront_payment_routes
  FOR EACH ROW EXECUTE FUNCTION qos.prevent_payment_route_rewrite();--> statement-breakpoint
-- config_version pins 0068 (0 for built-in defaults). The route pins the
-- independent Payments binding version. Legacy Stripe has no Payments account.
ALTER TABLE qos.storefront_checkout_payment_attempts
  ADD COLUMN payment_route_id uuid,
  ADD COLUMN config_version integer,
  ADD COLUMN provider_account_id uuid,
  ADD CONSTRAINT payment_route_attempt_scope FOREIGN KEY (tenant_id, payment_route_id, processing_owner)
    REFERENCES qos.storefront_payment_routes (tenant_id, id, processing_owner) ON DELETE RESTRICT,
  ADD CONSTRAINT payment_route_attempt_account FOREIGN KEY (tenant_id, payment_route_id, provider_account_id)
    REFERENCES qos.storefront_payment_routes (tenant_id, id, provider_account_id) ON DELETE RESTRICT,
  ADD CONSTRAINT payment_route_attempt_snapshot CHECK (
    (payment_route_id IS NULL AND config_version IS NULL AND provider_account_id IS NULL)
    OR (payment_route_id IS NOT NULL AND config_version IS NOT NULL AND config_version >= 0
        AND (processing_owner = 'payments_service') = (provider_account_id IS NOT NULL))
  );--> statement-breakpoint
CREATE FUNCTION qos.protect_attempt_routing() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.payment_route_id IS NOT NULL OR NEW.payment_route_id IS NOT NULL) AND
    ROW(NEW.payment_route_id, NEW.config_version, NEW.provider_account_id, NEW.processing_owner,
        NEW.tenant_id, NEW.basket_id, NEW.quote_id, NEW.payments_merchant_key, NEW.payments_merchant_reference,
        NEW.business_payment_key, NEW.payments_idempotency_key, NEW.return_url, NEW.cancel_url)
    IS DISTINCT FROM
    ROW(OLD.payment_route_id, OLD.config_version, OLD.provider_account_id, OLD.processing_owner,
        OLD.tenant_id, OLD.basket_id, OLD.quote_id, OLD.payments_merchant_key, OLD.payments_merchant_reference,
        OLD.business_payment_key, OLD.payments_idempotency_key, OLD.return_url, OLD.cancel_url)
  THEN
    RAISE EXCEPTION 'Payment attempt routing is immutable';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER freeze_attempt_routing BEFORE UPDATE ON qos.storefront_checkout_payment_attempts
  FOR EACH ROW EXECUTE FUNCTION qos.protect_attempt_routing();
