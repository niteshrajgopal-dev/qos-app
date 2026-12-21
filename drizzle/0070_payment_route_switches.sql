-- Operator-issued approval for one immutable source route. No initial approvals or route changes.
CREATE TABLE qos.payment_route_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  source_route_id uuid NOT NULL REFERENCES qos.storefront_payment_routes(id),
  target_owner text NOT NULL CHECK (target_owner IN ('legacy_qos','payments_service')),
  administrator_subject text NOT NULL CHECK (length(btrim(administrator_subject)) BETWEEN 1 AND 128),
  approved_by text NOT NULL CHECK (length(btrim(approved_by)) BETWEEN 1 AND 128),
  approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  CHECK (btrim(approved_by) <> btrim(administrator_subject))
);--> statement-breakpoint
CREATE INDEX payment_route_approval_source ON qos.payment_route_approvals(tenant_id,source_route_id);--> statement-breakpoint
REVOKE ALL ON qos.payment_route_approvals FROM PUBLIC, qos_app;--> statement-breakpoint
GRANT SELECT ON qos.payment_route_approvals TO qos_app;--> statement-breakpoint
ALTER TABLE qos.payment_route_approvals ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE qos.payment_route_approvals FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY route_approval_tenant ON qos.payment_route_approvals
  USING (tenant_id = nullif(current_setting('qos.current_tenant_id', true), '')::uuid);--> statement-breakpoint
-- The only write copies a reviewed immutable policy. An approval becomes unusable as soon
-- as any newer route exists, even when another operator later restores the same owner.
CREATE FUNCTION qos.apply_payment_route_switch(
  p_tenant uuid, p_store uuid, p_version integer, p_approval uuid, p_owner text, p_actor text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  source qos.storefront_payment_routes%ROWTYPE;
  approval qos.payment_route_approvals%ROWTYPE;
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('qos.current_tenant_id', true), '')::uuid
    THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('qos.payment.route:' || p_store::text, 0));
  SELECT * INTO source FROM qos.storefront_payment_routes
    WHERE tenant_id = p_tenant AND storefront_id = p_store ORDER BY route_version DESC LIMIT 1;
  IF NOT FOUND OR source.route_version IS DISTINCT FROM p_version OR source.processing_owner = p_owner
     OR source.policy->>'environment' IS DISTINCT FROM 'sandbox'
     OR source.policy->>'provider' IS DISTINCT FROM 'stripe'
     OR source.policy->>'currency' IS DISTINCT FROM 'AED' THEN RETURN NULL; END IF;
  PERFORM 1 FROM qos.staff_memberships m JOIN qos.staff_identities i ON i.id = m.staff_identity_id
    JOIN qos.tenants t ON t.id = m.tenant_id JOIN qos.storefronts s ON s.tenant_id = t.id
    WHERE t.id = p_tenant AND t.status = 'active' AND t.base_currency = 'AED'
      AND s.id = p_store AND s.status = 'active' AND i.provider_subject = p_actor
      AND m.status = 'active' AND m.role = 'administrator' FOR SHARE OF m, i, t, s;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO approval FROM qos.payment_route_approvals
    WHERE id = p_approval AND tenant_id = p_tenant AND source_route_id = source.id
      AND administrator_subject = p_actor AND target_owner = p_owner AND revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND OR approval.approved_at > clock_timestamp()
     OR approval.approved_at + interval '15 minutes' <= clock_timestamp() THEN RETURN NULL; END IF;
  INSERT INTO qos.storefront_payment_routes
    (tenant_id, storefront_id, route_version, provider_account_id, binding_version, processing_owner, policy, published_by)
    VALUES (p_tenant, p_store, p_version + 1, source.provider_account_id, source.binding_version,
      p_owner, source.policy, p_actor);
  RETURN p_version + 1;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION qos.apply_payment_route_switch(uuid,uuid,integer,uuid,text,text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION qos.apply_payment_route_switch(uuid,uuid,integer,uuid,text,text) TO qos_app;
