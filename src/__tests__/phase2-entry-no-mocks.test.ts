import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/* QOS-192: Phase 2 entry pages and the branch context UI render only server
   data or honest empty states. None of them may read the Phase 1 mock data or
   the prototype's sample stores. */
const SURFACES = [
  "../app/tenants/[tenantId]/inventory/page.tsx",
  "../app/tenants/[tenantId]/inventory/inventory-screen.tsx",
  "../app/tenants/[tenantId]/inventory/inventory-client.ts",
  "../app/tenants/[tenantId]/inventory/unit-editor.tsx",
  "../app/tenants/[tenantId]/inventory/item-editor.tsx",
  "../app/tenants/[tenantId]/inventory/item-conversions-panel.tsx",
  "../app/tenants/[tenantId]/inventory/conversion-preview-panel.tsx",
  "../lib/inventory/conversion-preview.ts",
  "../app/tenants/[tenantId]/inventory/inventory-tabs.ts",
  "../app/tenants/[tenantId]/inventory/supplier-editor.tsx",
  "../app/tenants/[tenantId]/inventory/warehouse-editor.tsx",
  "../app/tenants/[tenantId]/inventory/dependency-notice.tsx",
  "../app/tenants/[tenantId]/inventory/suppliers/new/page.tsx",
  "../app/tenants/[tenantId]/inventory/suppliers/[supplierPublicId]/page.tsx",
  "../app/tenants/[tenantId]/inventory/warehouses/new/page.tsx",
  "../app/tenants/[tenantId]/inventory/warehouses/[warehousePublicId]/page.tsx",
  "../lib/inventory/suppliers.ts",
  "../lib/inventory/warehouses.ts",
  "../lib/inventory/categories.ts",
  "../lib/inventory/reference-costs.ts",
  "../lib/inventory/cost-completeness.ts",
  "../app/tenants/[tenantId]/inventory/category-editor.tsx",
  "../app/tenants/[tenantId]/inventory/item-cost-panel.tsx",
  "../app/tenants/[tenantId]/inventory/inventory-filters.ts",
  "../app/tenants/[tenantId]/inventory/categories/new/page.tsx",
  "../app/tenants/[tenantId]/inventory/categories/[categoryPublicId]/page.tsx",
  "../app/tenants/[tenantId]/inventory/stock-panel.tsx",
  "../lib/inventory/stock-ledger.ts",
  "../lib/inventory/stock-posting.ts",
  "../lib/inventory/stock-policy.ts",
  "../app/tenants/[tenantId]/kitchen/page.tsx",
  "../app/tenants/[tenantId]/sales/page.tsx",
  "../app/tenants/[tenantId]/reports/page.tsx",
  "../app/tenants/[tenantId]/catalogue/recipes/page.tsx",
  "../app/tenants/[tenantId]/catalogue/recipes/recipes-screen.tsx",
  "../app/tenants/[tenantId]/catalogue/recipes/recipes-client.ts",
  "../app/tenants/[tenantId]/catalogue/recipes/recipes-tabs.ts",
  "../app/tenants/[tenantId]/catalogue/recipes/recipe-states.tsx",
  "../app/tenants/[tenantId]/catalogue/recipes/recipe-editor.tsx",
  "../app/tenants/[tenantId]/catalogue/recipes/recipe-versions-panel.tsx",
  "../app/tenants/[tenantId]/catalogue/recipes/recipe-lines-panel.tsx",
  "../app/tenants/[tenantId]/catalogue/recipes/recipe-steps-panel.tsx",
  "../app/tenants/[tenantId]/catalogue/recipes/recipe-links-panel.tsx",
  "../app/tenants/[tenantId]/catalogue/recipes/recipe-version-screen.tsx",
  "../app/tenants/[tenantId]/catalogue/recipes/sellable-links-tab.tsx",
  "../app/tenants/[tenantId]/catalogue/recipes/link-dialog.tsx",
  "../app/tenants/[tenantId]/catalogue/recipes/consumption-preview-panel.tsx",
  "../lib/recipes/recipes.ts",
  "../lib/recipes/versions.ts",
  "../lib/recipes/links.ts",
  "../lib/recipes/views.ts",
  "../lib/recipes/resolution.ts",
  "../lib/recipes/resolution-service.ts",
  "../app/tenants/[tenantId]/orders/page.tsx",
  "../components/staff/orders-screen.tsx",
  "../lib/staff/orders.ts",
  "../lib/staff/orders-view.ts",
  "../lib/staff/orders-copy.ts",
  "../app/api/tenants/[tenantId]/staff/orders/route.ts",
  "../app/tenants/[tenantId]/settings/branches/page.tsx",
  "../app/tenants/[tenantId]/settings/branches/branches-settings-screen.tsx",
  "../components/staff/phase2-entry-screen.tsx",
  "../components/staff/branch-change-guard.tsx",
  "../components/staff/StaffAppShell.tsx",
  "../components/portal/PortalTopBar.tsx",
  "../lib/staff/branch-selection.ts",
  "../lib/staff/branch-context.ts",
  "../lib/staff/branch-context-client.ts",
  "../lib/staff/branch-change-guard-state.ts",
];

describe("Phase 2 entry surfaces use real data only", () => {
  for (const relative of SURFACES) {
    it(`${relative} does not import mocks, fixtures or prototype stores`, () => {
      const content = readFileSync(resolve(__dirname, relative), "utf-8");
      expect(content).not.toMatch(/from\s+["']@\/mocks/);
      expect(content).not.toMatch(/import.*@\/mocks/);
      expect(content).not.toMatch(/fixtures/);
      expect(content).not.toMatch(/qos-phase2-v1|useP2\(|sampleP2/);
      expect(content).not.toMatch(/SampleDataNotice/);
    });
  }
});
