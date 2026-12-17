import { z } from "zod";

import { StorefrontConflictError, StorefrontError } from "@/lib/storefront/storefronts";
import { isBranchAuthorized, type OperatorPaymentSettings, type PaymentSettingsScope } from "./contract";

export const setupBasis = z.strictObject({
  locationPublicId: z.string().regex(/^loc_[a-zA-Z0-9_-]+$/),
  configVersion: z.number().int().nonnegative(),
  routeVersion: z.number().int().nonnegative().nullable(),
});

export type SetupBasis = z.infer<typeof setupBasis>;

/** Check versions under the storefront and routing locks. Revision 1 can recur after publication. */
export function assertSetupBasis(
  basis: SetupBasis,
  scope: PaymentSettingsScope,
  operator: OperatorPaymentSettings,
  publishedVersion: number,
  branches: readonly { publicId: string; status: string }[],
) {
  if (basis.configVersion !== publishedVersion || basis.routeVersion !== (operator.routeVersion ?? null)) {
    throw new StorefrontConflictError("The published settings or payment route changed. Reload this store.", "basis");
  }
  if (operator.registration !== "registered" ||
      !isBranchAuthorized(scope, basis.locationPublicId) ||
      !branches.some(b => b.publicId === basis.locationPublicId && b.status === "active")) {
    throw new StorefrontError("Select an active branch covered by this payment route.", 403);
  }
}
