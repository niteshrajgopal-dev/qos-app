import Image from "next/image";

import { StaffSignInForm } from "@/app/staff/sign-in/staff-sign-in-form";
import { Logo } from "@/design-system";
import { readStaffEntra, staffEntraRequested } from "@/lib/staff/entra";
import { staffEmailAvailable } from "@/lib/staff/verification";

export const dynamic = "force-dynamic";

export default async function StaffSignInPage({
  searchParams,
}: {
  searchParams: Promise<{ microsoft?: string }>;
}) {
  const microsoft = !!readStaffEntra();
  const failed = (await searchParams).microsoft === "failed";
  return (
    <div className="qos-login" data-qos-theme="dark">
      <div className="qos-login-brand">
        <Image
          src="/brand/motif-orbital-hero.png"
          alt=""
          fill
          priority
          sizes="(max-width: 900px) 100vw, 50vw"
          style={{ objectFit: "cover", opacity: 0.9 }}
        />
        <div
          style={{
            position: "absolute",
            inset: 0,
            background:
              "linear-gradient(180deg, rgba(5,7,14,.35), rgba(5,7,14,.85))",
          }}
        />
        <Logo variant="navy" height={26} style={{ position: "relative" }} />
        <div style={{ position: "relative", maxWidth: 460 }}>
          <h1 className="qosp-auth-title">
            Ideas today.
            <br />
            <em>Impact tomorrow.</em>
          </h1>
          <p
            style={{
              marginTop: 14,
              fontSize: 16,
              lineHeight: "24px",
              color: "var(--text-secondary)",
            }}
          >
            The orchestration layer for your commerce operations — channels,
            catalogue, locations and integrations in one place.
          </p>
        </div>
        <div className="qos-login-brand-foot">
          <span>Higher quality</span>
          <span>Brighter possibilities</span>
        </div>
      </div>
      <div className="qos-login-panel">
        <StaffSignInForm
          microsoft={microsoft}
          failed={failed}
          allowSignup={!staffEntraRequested() && staffEmailAvailable()}
        />
      </div>
    </div>
  );
}
