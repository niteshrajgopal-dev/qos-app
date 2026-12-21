-- QOS-258. No initial operators, role grants, route changes or approvals.
CREATE TABLE qos.payment_route_operators (
  tenant_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  login_name text NOT NULL CHECK (login_name = btrim(login_name) AND login_name LIKE '%@%'),
  PRIMARY KEY (tenant_id, storefront_id, login_name),
  FOREIGN KEY (tenant_id, storefront_id)
    REFERENCES qos.storefront_payment_merchants(tenant_id, storefront_id) ON DELETE RESTRICT
);--> statement-breakpoint
REVOKE ALL ON qos.payment_route_operators FROM PUBLIC, qos_app;--> statement-breakpoint
ALTER TABLE qos.payment_route_operators ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE qos.payment_route_operators FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY route_operator_tenant ON qos.payment_route_operators
  USING (tenant_id = nullif(current_setting('qos.current_tenant_id', true), '')::uuid);--> statement-breakpoint

-- SESSION_USER is the authenticated individual login, never a client-supplied actor.
-- The tenant GUC only narrows scope. It does not establish operator authority.
CREATE FUNCTION qos.manage_route_approval(
  p_tenant uuid, p_store uuid, p_source uuid, p_target text,
  p_admin uuid, p_action text, p_request uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor text := session_user;
  source qos.storefront_payment_routes%ROWTYPE;
  merchant qos.storefront_payment_merchants%ROWTYPE;
  approval qos.payment_route_approvals%ROWTYPE;
  subject text;
  reviewed jsonb;
BEGIN
  IF p_tenant IS NULL OR p_tenant IS DISTINCT FROM nullif(current_setting('qos.current_tenant_id', true), '')::uuid
     OR p_action IS NULL OR p_action NOT IN ('preview','approve','revoke')
     OR p_target IS NULL OR p_target NOT IN ('legacy_qos','payments_service')
     OR (p_action = 'preview' AND p_request IS NOT NULL)
     OR (p_action <> 'preview' AND (p_source IS NULL OR p_request IS NULL))
     OR actor = 'qos_app' THEN RETURN NULL; END IF;

  PERFORM 1 FROM qos.payment_route_operators
    WHERE tenant_id = p_tenant AND storefront_id = p_store AND login_name = actor FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('qos.payment.route:' || p_store::text, 0));
  SELECT * INTO source FROM qos.storefront_payment_routes
    WHERE tenant_id = p_tenant AND storefront_id = p_store ORDER BY route_version DESC LIMIT 1;
  IF NOT FOUND OR (p_source IS NOT NULL AND p_source <> source.id)
     OR p_target = source.processing_owner THEN RETURN NULL; END IF;

  -- Revocation must still work if membership or readiness changed after issuance.
  IF p_action = 'revoke' THEN
    UPDATE qos.payment_route_approvals a SET revoked_at = coalesce(a.revoked_at,clock_timestamp())
      FROM qos.staff_identities i WHERE i.id = p_admin AND i.provider_subject = a.administrator_subject
      AND a.id = p_request AND a.tenant_id = p_tenant AND a.source_route_id = source.id
      AND a.target_owner = p_target AND a.approved_by = actor
      RETURNING a.* INTO approval;
    IF NOT FOUND THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('state','revoked','approvalId',approval.id,'revokedAt',approval.revoked_at);
  END IF;

  IF NOT (source.policy @> '{"schemaVersion":1,"environment":"sandbox","provider":"stripe","currency":"AED","card":true,"hostedCheckout":true}'::jsonb)
    THEN RETURN NULL; END IF;
  SELECT i.provider_subject INTO subject FROM qos.staff_memberships m
    JOIN qos.staff_identities i ON i.id = m.staff_identity_id
    JOIN qos.tenants t ON t.id = m.tenant_id JOIN qos.storefronts s ON s.tenant_id = t.id
    WHERE t.id = p_tenant AND t.status = 'active' AND t.base_currency = 'AED'
      AND s.id = p_store AND s.status = 'active' AND i.id = p_admin
      AND lower(btrim(i.email)) <> lower(actor) AND lower(btrim(i.provider_subject)) <> lower(actor)
      AND m.status = 'active' AND m.role = 'administrator' FOR SHARE OF m,i,t,s;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO STRICT merchant FROM qos.storefront_payment_merchants
    WHERE tenant_id = p_tenant AND storefront_id = p_store FOR SHARE;
  reviewed := jsonb_build_object(
    'tenantId',p_tenant,'storefrontId',p_store,'administratorId',p_admin,
    'sourceRouteId',source.id,'routeVersion',source.route_version,
    'currentOwner',source.processing_owner,'targetOwner',p_target,
    'applicationId',merchant.application_id,'merchantId',merchant.merchant_id,
    'merchantReference',merchant.merchant_reference,'providerAccountId',source.provider_account_id,
    'bindingVersion',source.binding_version,'policy',source.policy);
  IF p_action = 'preview' THEN RETURN reviewed || jsonb_build_object('state','preview'); END IF;

  -- All issues serialize with 0070. A retry returns the original deadline.
  SELECT * INTO approval FROM qos.payment_route_approvals
    WHERE tenant_id = p_tenant AND source_route_id = source.id
      AND administrator_subject = subject AND target_owner = p_target AND revoked_at IS NULL
      AND approved_at + interval '15 minutes' > clock_timestamp()
    ORDER BY approved_at DESC,id DESC LIMIT 1 FOR UPDATE;
  IF FOUND THEN
    IF approval.id <> p_request OR approval.approved_by <> actor OR approval.approved_at > clock_timestamp()
      THEN RETURN NULL; END IF;
  ELSE
    INSERT INTO qos.payment_route_approvals
      (id,tenant_id,source_route_id,target_owner,administrator_subject,approved_by)
      VALUES (p_request,p_tenant,source.id,p_target,subject,actor)
      ON CONFLICT (id) DO NOTHING RETURNING * INTO approval;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  RETURN reviewed || jsonb_build_object('state','approved','approvalId',approval.id,
    'expiresAt',approval.approved_at + interval '15 minutes');
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION qos.manage_route_approval(uuid,uuid,uuid,text,uuid,text,uuid) FROM PUBLIC, qos_app;
