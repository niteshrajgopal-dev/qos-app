import { NextResponse } from "next/server";

import {
  PaymentSettingsValidationError,
  SUPPORTED_PUBLIC_PAYMENT_SETTINGS_CONTRACT_VERSIONS,
} from "@/lib/payments-settings/contract";
import { StorefrontDeploymentBindingError } from "@/lib/storefront/storefront-deployment-binding";
import { storefrontErrorResponse } from "@/lib/storefront/http";

export function paymentSettingsErrorResponse(error: unknown) {
  if (error instanceof PaymentSettingsValidationError) {
    return NextResponse.json(
      {
        error: error.message,
        field: error.field,
        issues: error.issues,
        ...(error.field === "contractVersion"
          ? { supportedContractVersions: SUPPORTED_PUBLIC_PAYMENT_SETTINGS_CONTRACT_VERSIONS }
          : {}),
      },
      { status: error.statusCode },
    );
  }

  if (error instanceof StorefrontDeploymentBindingError) {
    return NextResponse.json(
      { error: error.message, field: error.field },
      { status: error.statusCode },
    );
  }

  return storefrontErrorResponse(error);
}
