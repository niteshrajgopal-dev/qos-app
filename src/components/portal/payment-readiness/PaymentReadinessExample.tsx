"use client";

import { useState } from "react";

import { Tabs } from "@/design-system";
import { staffDocumentDirection, type StaffLocale } from "@/lib/staff/locale";

import { paymentReadinessCopy } from "./copy";
import { PaymentReadinessPanel } from "./PaymentReadinessPanel";
import {
  fixturePayload,
  fixtureSelection,
  incompleteAzurPayload,
  publishedManifestNotReadyPayload,
  readStorefrontPaymentFixture,
  rollbackPayload,
} from "./fixtures";
import type { PaymentReadinessDemoId, PaymentReadinessPanelProps } from "./types";

export const PAYMENT_READINESS_DEMO_IDS: PaymentReadinessDemoId[] = [
  "quotes",
  "azur",
  "unregistered",
  "mismatch",
  "loading",
  "unknown",
  "unavailable",
  "unauthorized",
  "manifest-not-ready",
  "rollback",
  "incomplete-azur",
];

export function paymentReadinessDemoProps(demo: PaymentReadinessDemoId): PaymentReadinessPanelProps {
  switch (demo) {
    case "quotes":
      return {
        selection: fixtureSelection("quotes"),
        requestStatus: "authorized",
        payload: fixturePayload("quotes"),
      };
    case "azur":
      return {
        selection: fixtureSelection("azur"),
        requestStatus: "authorized",
        payload: fixturePayload("azur"),
      };
    case "unregistered":
      return {
        selection: fixtureSelection("unregistered"),
        requestStatus: "authorized",
        payload: fixturePayload("unregistered"),
      };
    case "mismatch":
      return {
        selection: fixtureSelection("azur"),
        requestStatus: "authorized",
        payload: fixturePayload("quotes"),
      };
    case "loading":
      return {
        selection: fixtureSelection("azur"),
        requestStatus: "loading",
        payload: fixturePayload("quotes"),
      };
    case "unknown":
      return {
        selection: fixtureSelection("quotes"),
        requestStatus: "unknown",
        payload: fixturePayload("quotes"),
      };
    case "unavailable":
      return {
        selection: fixtureSelection("quotes"),
        requestStatus: "unavailable",
        payload: fixturePayload("quotes"),
      };
    case "unauthorized":
      return {
        selection: fixtureSelection("quotes"),
        requestStatus: "unauthorized",
        payload: fixturePayload("quotes"),
      };
    case "manifest-not-ready":
      return {
        selection: fixtureSelection("quotes"),
        requestStatus: "authorized",
        payload: publishedManifestNotReadyPayload(),
      };
    case "rollback":
      return {
        selection: fixtureSelection("azur"),
        requestStatus: "authorized",
        payload: rollbackPayload("azur"),
      };
    case "incomplete-azur":
      return {
        selection: fixtureSelection("azur"),
        requestStatus: "authorized",
        payload: incompleteAzurPayload(),
      };
  }
}

function demoLabel(demo: PaymentReadinessDemoId): string {
  return demo;
}

export function PaymentReadinessExample({
  demo,
  locale = "en",
  onDemoChange,
}: {
  demo?: PaymentReadinessDemoId;
  locale?: StaffLocale;
  onDemoChange?: (demo: PaymentReadinessDemoId) => void;
}) {
  const [uncontrolled, setUncontrolled] = useState<PaymentReadinessDemoId>("quotes");
  const active = demo ?? uncontrolled;
  const setActive = (next: PaymentReadinessDemoId) => {
    onDemoChange?.(next);
    if (demo === undefined) {
      setUncontrolled(next);
    }
  };
  const direction = staffDocumentDirection(locale);
  const panelProps = paymentReadinessDemoProps(active);
  const description =
    active === "quotes" || active === "azur" || active === "unregistered"
      ? readStorefrontPaymentFixture(active).description
      : undefined;

  return (
    <div
      data-payment-readiness-example="true"
      lang={locale}
      dir={direction}
      style={{
        display: "grid",
        gap: "var(--space-4)",
        minWidth: 0,
        maxWidth: "100%",
        paddingInline: "var(--space-4)",
        paddingBlock: "var(--space-4)",
      }}
    >
      <nav aria-label={paymentReadinessCopy(locale).title}>
        <Tabs
          value={active}
          onChange={(id) => setActive(id as PaymentReadinessDemoId)}
          tabs={PAYMENT_READINESS_DEMO_IDS.map((id) => ({ id, label: demoLabel(id) }))}
          style={{ flexWrap: "wrap", overflowX: "visible", rowGap: "var(--space-2)" }}
        />
      </nav>
      {description ? (
        <p style={{ margin: 0, color: "var(--text-secondary)", fontSize: "var(--text-body-sm-size)" }}>{description}</p>
      ) : null}
      <PaymentReadinessPanel {...panelProps} locale={locale} />
    </div>
  );
}
