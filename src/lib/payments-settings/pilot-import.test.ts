import { describe, expect, it } from "vitest";
import { isRedirectAllowed } from "@/lib/payments-service/client";
import { quotesLocationFixtures } from "@/lib/seed/fixtures/quotes-locations";
import { comparePilotBranches } from "./pilot-import";
import { routePolicy } from "./routing";

const quotes = quotesLocationFixtures.map(location => ({ ...location, status: "active" as const }));
const policy = {
  schemaVersion: 1, environment: "sandbox", provider: "stripe", currency: "AED",
  locationPublicIds: quotes.map(q => q.publicId), returnUrl: "https://quotes.dev.qosapp.com/checkout/success",
  cancelUrl: "https://quotes.dev.qosapp.com/checkout/cancelled", redirectAllowlist: ["checkout.stripe.com"],
  hostedCheckout: true, card: true, refunds: true, partialRefunds: true,
};

describe("QOS-246 Development adoption boundary", () => {
  it("reports extra, missing and duplicate branches including the alternative HBZ id", () => {
    const hbz = quotes.find(q => q.slug === "hbz-stadium")!;
    const alias = { ...hbz, publicId: "loc_hbz-stadium_a02d8b1b" };
    expect(comparePilotBranches("quotes", quotes)).toEqual([]);
    expect(comparePilotBranches("quotes", [...quotes, alias])).toEqual([
      "duplicate loc_quotes_hbz", "extra loc_hbz-stadium_a02d8b1b",
    ]);
    expect(comparePilotBranches("quotes", [alias, ...quotes.filter(q => q !== hbz)])).toEqual([
      "missing loc_quotes_hbz", "extra loc_hbz-stadium_a02d8b1b",
    ]);
    expect(comparePilotBranches("azur", [
      { publicId: "loc_al-warqaa_a8e66638", slug: "al-warqaa", status: "active" }, hbz,
    ])).toEqual(["extra loc_quotes_hbz"]);
  });

  it.each([
    { currency: "USD" }, { environment: "live" }, { hostedCheckout: false }, { card: false },
    { locationPublicIds: [] }, { locationPublicIds: ["loc_a", "loc_a"] },
    { redirectAllowlist: ["checkout.stripe.com", "different.example"] }, { refunds: false },
    { unexpectedField: true },
  ])("rejects an unsupported policy %j", change => {
    expect(routePolicy.safeParse(policy).success).toBe(true);
    expect(routePolicy.safeParse({ ...policy, ...change }).success).toBe(false);
  });

  it.each(["http://checkout.stripe.com/", "https://checkout.stripe.com.evil.invalid/",
    "https://checkout.stripe.com:8443/", "https://foreign@checkout.stripe.com/"])(
    "rejects a non-matching provider origin %s", url => {
      expect(isRedirectAllowed(url, policy.redirectAllowlist)).toBe(false);
    },
  );
});
