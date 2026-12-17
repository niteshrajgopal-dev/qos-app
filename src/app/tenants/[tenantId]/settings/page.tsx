import Link from "next/link";

import { SettingsScreen } from "@/components/platform/team-settings-screen";
import { SampleDataNotice } from "@/components/staff/sample-data-notice";

export default async function TenantSettingsPage({ params }: { params: Promise<{ tenantId: string }> }) {
  const { tenantId } = await params;
  return (
    <>
      <div>
        <Link href={`/tenants/${tenantId}/settings/payments`} className="qos-btn" data-variant="secondary" lang="en">
          Payment setup
        </Link>
      </div>
      <SampleDataNotice />
      <SettingsScreen />
    </>
  );
}
