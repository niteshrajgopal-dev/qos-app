-- MANUAL (Nitesh): QOS-201 stock ledger and posting foundation. Apply with the
-- admin connection after 0065 (it references 0060's inventory_items and
-- inventory_units and 0061's inventory_warehouses) and before deploying the
-- matching web/API image. Journal `when` is 1793900000000 (after 0065's
-- 1793800000000).
-- Additive only: two new tenant tables, one append-only guard function with
-- its triggers, and one extra unique constraint on inventory_warehouses
-- (tenant_id, id, location_id) so a movement's branch must be its warehouse's
-- branch. No seeded rows and no change to existing rows.
-- stock_operations holds one row per logical stock operation: the tenant-wide
-- idempotency key and the source document are unique, so an operation posts
-- exactly once. stock_movements holds its signed lines in the item's storage
-- unit. Both are append-only: qos_app has SELECT and INSERT only, and a
-- trigger refuses UPDATE and DELETE for every role. A correction is a linked
-- reversal operation, never an edit. There is no balance table: balances are
-- sums of movements, so no editable balance field exists.

ALTER TABLE "qos"."inventory_warehouses" ADD CONSTRAINT "inventory_warehouses_tenant_id_location_unique" UNIQUE ("tenant_id", "id", "location_id");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "qos"."stock_operations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL,
  "public_id" text NOT NULL,
  "kind" text NOT NULL,
  "location_id" uuid NOT NULL,
  "warehouse_id" uuid NOT NULL,
  "idempotency_key" text NOT NULL,
  "request_hash" text NOT NULL,
  "source_type" text NOT NULL,
  "source_public_id" text NOT NULL,
  "source_reference" text,
  "reverses_operation_id" uuid,
  "reason" text,
  "effective_at" timestamp with time zone NOT NULL,
  "recorded_at" timestamp with time zone NOT NULL,
  "actor_subject" text NOT NULL,
  "actor_role" text NOT NULL,
  "line_count" integer NOT NULL,
  "policy" jsonb NOT NULL,
  CONSTRAINT "stock_operations_public_id_check" CHECK ("public_id" ~ '^stkop_[a-z0-9_-]+$'),
  CONSTRAINT "stock_operations_kind_check" CHECK ("kind" IN ('opening_stock', 'receipt', 'waste', 'count_adjustment', 'sale_consumption', 'reversal')),
  CONSTRAINT "stock_operations_idempotency_key_check" CHECK ("idempotency_key" ~ '^[A-Za-z0-9._:-]{8,200}$'),
  CONSTRAINT "stock_operations_request_hash_check" CHECK ("request_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "stock_operations_source_type_check" CHECK ("source_type" ~ '^[a-z][a-z0-9_]{1,47}$'),
  CONSTRAINT "stock_operations_source_public_id_check" CHECK (char_length("source_public_id") BETWEEN 1 AND 120),
  CONSTRAINT "stock_operations_source_reference_check" CHECK ("source_reference" IS NULL OR char_length("source_reference") <= 200),
  CONSTRAINT "stock_operations_reason_check" CHECK ("reason" IS NULL OR char_length("reason") <= 400),
  CONSTRAINT "stock_operations_reversal_check" CHECK (("kind" = 'reversal') = ("reverses_operation_id" IS NOT NULL)),
  CONSTRAINT "stock_operations_reversal_reason_check" CHECK ("kind" <> 'reversal' OR "reason" IS NOT NULL),
  CONSTRAINT "stock_operations_not_future_check" CHECK ("effective_at" <= "recorded_at" + interval '2 minutes'),
  CONSTRAINT "stock_operations_actor_role_check" CHECK ("actor_role" IN ('administrator', 'user')),
  CONSTRAINT "stock_operations_line_count_check" CHECK ("line_count" BETWEEN 1 AND 200),
  CONSTRAINT "stock_operations_tenant_id_id_unique" UNIQUE ("tenant_id", "id"),
  CONSTRAINT "stock_operations_tenant_public_id_unique" UNIQUE ("tenant_id", "public_id"),
  CONSTRAINT "stock_operations_tenant_idempotency_unique" UNIQUE ("tenant_id", "idempotency_key"),
  CONSTRAINT "stock_operations_source_unique" UNIQUE ("tenant_id", "source_type", "source_public_id"),
  CONSTRAINT "stock_operations_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "qos"."tenants"("id") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "stock_operations_warehouse_location_fk" FOREIGN KEY ("tenant_id", "warehouse_id", "location_id") REFERENCES "qos"."inventory_warehouses"("tenant_id", "id", "location_id") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "stock_operations_location_fk" FOREIGN KEY ("tenant_id", "location_id") REFERENCES "qos"."locations"("tenant_id", "id") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "stock_operations_reverses_fk" FOREIGN KEY ("tenant_id", "reverses_operation_id") REFERENCES "qos"."stock_operations"("tenant_id", "id") ON DELETE restrict ON UPDATE no action
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "stock_operations_one_reversal_unique" ON "qos"."stock_operations" USING btree ("tenant_id", "reverses_operation_id") WHERE "reverses_operation_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_operations_tenant_warehouse_effective_idx" ON "qos"."stock_operations" USING btree ("tenant_id", "warehouse_id", "effective_at");--> statement-breakpoint
ALTER TABLE "qos"."stock_operations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "qos"."stock_operations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "qos"."stock_operations" FROM qos_app;--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "qos"."stock_operations" TO qos_app;--> statement-breakpoint
CREATE POLICY "stock_operations_tenant_isolation" ON "qos"."stock_operations"
  AS PERMISSIVE FOR ALL
  TO qos_app
  USING (tenant_id = nullif(current_setting('qos.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('qos.current_tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "qos"."stock_movements" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL,
  "public_id" text NOT NULL,
  "operation_id" uuid NOT NULL,
  "line_number" integer NOT NULL,
  "location_id" uuid NOT NULL,
  "warehouse_id" uuid NOT NULL,
  "warehouse_code" text NOT NULL,
  "item_id" uuid NOT NULL,
  "quantity_micros" bigint NOT NULL,
  "storage_unit_id" uuid NOT NULL,
  "entered_quantity_micros" bigint NOT NULL,
  "entered_unit_id" uuid NOT NULL,
  "conversion" jsonb NOT NULL,
  "value_status" text NOT NULL,
  "value_micros" bigint,
  "unit_cost_micros" bigint,
  "currency" char(3),
  "cost_source" text,
  "reverses_movement_id" uuid,
  "effective_at" timestamp with time zone NOT NULL,
  "recorded_at" timestamp with time zone NOT NULL,
  "actor_subject" text NOT NULL,
  "ledger_sequence" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  CONSTRAINT "stock_movements_public_id_check" CHECK ("public_id" ~ '^stkmv_[a-z0-9_-]+$'),
  CONSTRAINT "stock_movements_line_number_check" CHECK ("line_number" BETWEEN 1 AND 200),
  CONSTRAINT "stock_movements_quantity_check" CHECK ("quantity_micros" <> 0),
  CONSTRAINT "stock_movements_entered_quantity_check" CHECK ("entered_quantity_micros" <> 0 AND sign("entered_quantity_micros") = sign("quantity_micros")),
  CONSTRAINT "stock_movements_value_status_check" CHECK ("value_status" IN ('known', 'missing_cost', 'policy_pending')),
  CONSTRAINT "stock_movements_value_check" CHECK (("value_status" = 'known' AND "value_micros" IS NOT NULL AND "currency" IS NOT NULL AND "cost_source" IS NOT NULL) OR ("value_status" <> 'known' AND "value_micros" IS NULL AND "currency" IS NULL AND "cost_source" IS NULL)),
  CONSTRAINT "stock_movements_unit_cost_check" CHECK ("unit_cost_micros" IS NULL OR ("unit_cost_micros" >= 0 AND "value_status" = 'known')),
  CONSTRAINT "stock_movements_currency_check" CHECK ("currency" IS NULL OR "currency" ~ '^[A-Z]{3}$'),
  CONSTRAINT "stock_movements_cost_source_check" CHECK ("cost_source" IS NULL OR "cost_source" IN ('source_document', 'reversal')),
  CONSTRAINT "stock_movements_tenant_id_id_unique" UNIQUE ("tenant_id", "id"),
  CONSTRAINT "stock_movements_tenant_public_id_unique" UNIQUE ("tenant_id", "public_id"),
  CONSTRAINT "stock_movements_operation_line_unique" UNIQUE ("tenant_id", "operation_id", "line_number"),
  CONSTRAINT "stock_movements_operation_fk" FOREIGN KEY ("tenant_id", "operation_id") REFERENCES "qos"."stock_operations"("tenant_id", "id") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "stock_movements_warehouse_location_fk" FOREIGN KEY ("tenant_id", "warehouse_id", "location_id") REFERENCES "qos"."inventory_warehouses"("tenant_id", "id", "location_id") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "stock_movements_item_fk" FOREIGN KEY ("tenant_id", "item_id") REFERENCES "qos"."inventory_items"("tenant_id", "id") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "stock_movements_storage_unit_fk" FOREIGN KEY ("tenant_id", "storage_unit_id") REFERENCES "qos"."inventory_units"("tenant_id", "id") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "stock_movements_entered_unit_fk" FOREIGN KEY ("tenant_id", "entered_unit_id") REFERENCES "qos"."inventory_units"("tenant_id", "id") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "stock_movements_reverses_fk" FOREIGN KEY ("tenant_id", "reverses_movement_id") REFERENCES "qos"."stock_movements"("tenant_id", "id") ON DELETE restrict ON UPDATE no action
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "stock_movements_one_reversal_unique" ON "qos"."stock_movements" USING btree ("tenant_id", "reverses_movement_id") WHERE "reverses_movement_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_movements_position_idx" ON "qos"."stock_movements" USING btree ("tenant_id", "warehouse_id", "item_id", "effective_at", "ledger_sequence");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_movements_tenant_effective_idx" ON "qos"."stock_movements" USING btree ("tenant_id", "effective_at", "ledger_sequence");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_movements_tenant_item_idx" ON "qos"."stock_movements" USING btree ("tenant_id", "item_id");--> statement-breakpoint
ALTER TABLE "qos"."stock_movements" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "qos"."stock_movements" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "qos"."stock_movements" FROM qos_app;--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "qos"."stock_movements" TO qos_app;--> statement-breakpoint
CREATE POLICY "stock_movements_tenant_isolation" ON "qos"."stock_movements"
  AS PERMISSIVE FOR ALL
  TO qos_app
  USING (tenant_id = nullif(current_setting('qos.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('qos.current_tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE OR REPLACE FUNCTION qos.refuse_stock_ledger_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = qos
AS $$
BEGIN
  RAISE EXCEPTION 'Stock ledger rows are append-only. Post a reversal instead of changing %.', TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;--> statement-breakpoint
CREATE TRIGGER stock_operations_append_only
  BEFORE UPDATE OR DELETE ON qos.stock_operations
  FOR EACH ROW EXECUTE FUNCTION qos.refuse_stock_ledger_change();--> statement-breakpoint
CREATE TRIGGER stock_movements_append_only
  BEFORE UPDATE OR DELETE ON qos.stock_movements
  FOR EACH ROW EXECUTE FUNCTION qos.refuse_stock_ledger_change();

-- Down script (documentation only; not executed). Roll the application back first,
-- then run with the admin connection and delete the idx 66 row from
-- drizzle.__drizzle_migrations if it was recorded:
--   DROP TABLE IF EXISTS "qos"."stock_movements";
--   DROP TABLE IF EXISTS "qos"."stock_operations";
--   DROP FUNCTION IF EXISTS qos.refuse_stock_ledger_change();
--   ALTER TABLE "qos"."inventory_warehouses" DROP CONSTRAINT IF EXISTS "inventory_warehouses_tenant_id_location_unique";
