import { describe, expect, it } from "vitest";

import { laterPaymentsStatus } from "@/lib/payments-service/service-attempt";
import {
  mapPaymentsStatusToCheckoutStatus,
  resolveServiceTransition,
} from "@/lib/payments-service/state";

describe("Payments status mapping", () => {
  it("maps every normalised Payments status to a QOS attempt status", () => {
    expect(mapPaymentsStatusToCheckoutStatus("created")).toBe("provider_handoff");
    expect(mapPaymentsStatusToCheckoutStatus("pending")).toBe("provider_handoff");
    expect(mapPaymentsStatusToCheckoutStatus("requires_action")).toBe("provider_handoff");
    expect(mapPaymentsStatusToCheckoutStatus("processing")).toBe("provider_handoff");
    expect(mapPaymentsStatusToCheckoutStatus("unknown")).toBe("unknown");
    expect(mapPaymentsStatusToCheckoutStatus("succeeded")).toBe("succeeded");
    expect(mapPaymentsStatusToCheckoutStatus("partially_refunded")).toBe("succeeded");
    expect(mapPaymentsStatusToCheckoutStatus("refunded")).toBe("succeeded");
    expect(mapPaymentsStatusToCheckoutStatus("failed")).toBe("failed");
    expect(mapPaymentsStatusToCheckoutStatus("canceled")).toBe("cancelled");
  });
});

describe("Payments service transitions", () => {
  it("advances in-flight attempts to any proposed status", () => {
    expect(resolveServiceTransition("pending", "provider_handoff")).toMatchObject({
      status: "provider_handoff",
      changed: true,
    });
    expect(resolveServiceTransition("unknown", "succeeded")).toMatchObject({
      status: "succeeded",
      changed: true,
      flagReconciliation: false,
    });
  });

  it("ignores in-flight statuses that arrive after a terminal one", () => {
    expect(resolveServiceTransition("succeeded", "provider_handoff")).toEqual({
      status: "succeeded",
      changed: false,
      ignored: true,
      flagReconciliation: false,
    });
    expect(resolveServiceTransition("failed", "unknown")).toMatchObject({
      status: "failed",
      ignored: true,
    });
  });

  it("never loses a captured payment when terminal evidence conflicts", () => {
    expect(resolveServiceTransition("succeeded", "failed")).toEqual({
      status: "succeeded",
      changed: false,
      ignored: true,
      flagReconciliation: true,
    });
    expect(resolveServiceTransition("cancelled", "succeeded")).toEqual({
      status: "succeeded",
      changed: true,
      ignored: false,
      flagReconciliation: true,
    });
    expect(resolveServiceTransition("failed", "cancelled")).toMatchObject({
      status: "failed",
      ignored: true,
      flagReconciliation: false,
    });
  });

  it("treats a repeated status as a no-op", () => {
    expect(resolveServiceTransition("succeeded", "succeeded")).toEqual({
      status: "succeeded",
      changed: false,
      ignored: false,
      flagReconciliation: false,
    });
  });

  it("keeps the latest refund status within the captured family", () => {
    expect(laterPaymentsStatus("succeeded", "refunded")).toBe("refunded");
    expect(laterPaymentsStatus("refunded", "succeeded")).toBe("refunded");
    expect(laterPaymentsStatus("refunded", "partially_refunded")).toBe("refunded");
    expect(laterPaymentsStatus("partially_refunded", "refunded")).toBe("refunded");
    expect(laterPaymentsStatus("pending", "succeeded")).toBe("succeeded");
    expect(laterPaymentsStatus(null, "pending")).toBe("pending");
  });
});
