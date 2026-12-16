import { useState } from "react";
import { Check, CreditCard, LockKeyhole } from "lucide-react";

import { PortalField, PortalPanel } from "@/components/portal/workspace/PortalWorkspace";
import type { TenantPaymentSettings } from "@/lib/payments-settings/contract";
import type { PaymentSetup } from "@/lib/payments-settings/setup";
import { contrastRatio } from "@/lib/storefront/storefront-theme-schema";
import styles from "./setup.module.css";

const button = "action.continueToPayment";
const confirmation = "status.succeeded.title";
const corners = { none: 0, small: 6, medium: 12, large: 22 };

export function editCopy(tenant: TenantPaymentSettings, key: typeof button | typeof confirmation, text: string | undefined) {
  const overrides = { ...tenant.checkoutCopy.overrides };
  // An approved translation only covers its original English source.
  if (text !== undefined) overrides[key] = { en: text };
  else delete overrides[key];
  return { ...tenant, checkoutCopy: { overrides } };
}

export function CheckoutDesign({ data, tenant, storeName, update }: {
  data: PaymentSetup;
  storeName: string;
  tenant: TenantPaymentSettings;
  update: (next: TenantPaymentSettings) => void;
}) {
  const [success, setSuccess] = useState(false);
  const { defaults } = data;
  const overrides = tenant.checkoutCopy.overrides;
  const pay = overrides[button]?.en ?? defaults.button.en;
  const title = overrides[confirmation]?.en ?? defaults.confirmation.en;
  const { buttonText, buttonBackground, cornerRadius } = { ...defaults.branding, ...tenant.branding };
  const ratio = Math.floor(contrastRatio(buttonText, buttonBackground) * 100) / 100;
  const colors = { buttonText, buttonBackground };
  return (
    <div className={styles.grid}>
      <PortalPanel className={styles.card}>
        <h2 className="qosp-panel-title">Checkout design</h2>
        <p className={styles.hint}>Changes apply to every authorized branch of this storefront.</p>
        <PortalField label="Payment button">
          <input className="qos-input" value={pay} maxLength={defaults.button.maxLength} dir="auto"
            onChange={e => update(editCopy(tenant, button, e.target.value === defaults.button.en ? undefined : e.target.value))} />
        </PortalField>
        <PortalField label="Confirmation title">
          <input className="qos-input" value={title} maxLength={defaults.confirmation.maxLength} dir="auto"
            onChange={e => update(editCopy(tenant, confirmation, e.target.value === defaults.confirmation.en ? undefined : e.target.value))} />
        </PortalField>
        <p className={styles.hint}>Edited English copy appears in Arabic checkout until its translation is approved. The sandbox disclosure stays fixed.</p>
        <div className={styles.colors}>
          {(["buttonBackground", "buttonText"] as const).map(key => (
            <label key={key} className={styles.swatch}>
              {key === "buttonText" ? "Text colour" : "Button colour"}
              <span>
                <input type="color" value={colors[key]} onChange={e => update({
                  ...tenant, branding: { ...tenant.branding, ...colors, [key]: e.target.value.toUpperCase() },
                })} />
                <bdi>{colors[key]}</bdi>
              </span>
            </label>
          ))}
        </div>
        <div className={styles.row}>
          <span role="status" className={ratio < 4.5 ? styles.invalid : styles.hint}>
            Contrast {ratio.toFixed(2)}:1 {ratio < 4.5 && " · Minimum 4.5:1"}
          </span>
          <button className="qos-btn" data-variant="secondary" type="button"
            onClick={() => update({ ...tenant, branding: {} })}>Use store theme</button>
        </div>
        <PortalField label="Button corners">
          <select className="qos-select" value={cornerRadius}
            onChange={e => update({ ...tenant, branding: { ...tenant.branding,
              cornerRadius: e.target.value as keyof typeof corners } })}>
            {Object.keys(corners).map(name => <option key={name} value={name}>{name[0].toUpperCase() + name.slice(1)}</option>)}
          </select>
        </PortalField>
      </PortalPanel>
      <PortalPanel className={styles.card}>
        <div className={styles.row}>
          <h2 className="qosp-panel-title">Preview</h2>
          <div role="group" aria-label="Preview screen" className={styles.pills}>
            <button type="button" aria-pressed={!success} onClick={() => setSuccess(false)}>Checkout</button>
            <button type="button" aria-pressed={success} onClick={() => setSuccess(true)}>Confirmation</button>
          </div>
        </div>
        <section className={styles.receipt} dir="ltr" aria-label="Sample checkout">
          <strong className={styles.wordmark}><bdi>{storeName}</bdi></strong>
          {success ? <>
            <div className={styles.checkmark}><Check size={24} aria-hidden /></div>
            <h3>{title}</h3>
            <p>{data.publicPreview.checkoutCopy.entries["status.succeeded.body"].en}</p>
          </> : <>
            <h3>Your order</h3>
            <div className={styles.row}><span>Sample item × 1</span><span>AED 32.00</span></div>
          </>}
          <div className={styles.total}><strong>Total</strong><strong>AED 32.00</strong></div>
          {!success && <>
            <span className={styles.method}><CreditCard size={18} aria-hidden /> Card</span>
            <div className={styles.pay} style={{ backgroundColor: buttonBackground, color: buttonText,
              borderRadius: corners[cornerRadius] }}>
              <LockKeyhole size={16} aria-hidden /> {pay}
            </div>
          </>}
        </section>
        <p className={styles.hint}>Sample amount only. The preview cannot start a payment.</p>
      </PortalPanel>
    </div>
  );
}
