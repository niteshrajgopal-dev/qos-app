import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { GET as myMemberships } from "@/app/api/staff/me/memberships/route";
import { POST as requestAccess } from "@/app/api/staff/access-requests/route";
import { closeDbConnection } from "@/db";
import {
  hasIntegrationDatabase,
  integrationDatabaseUrl,
  resetAndMigrate,
} from "@/db/test-utils";
import { getStaffAuth } from "@/lib/staff/auth-server";
import { quotesLocationFixtures } from "@/lib/seed/fixtures/quotes-locations";
import { approveQuotesRequest } from "@/lib/staff/quotes-dev-approval";
import { requireAdministratorMembership } from "@/lib/staff/auth";
import {
  quotesTenantFixture,
  flowerTenantFixture,
} from "@/lib/tenant/fixtures";
import {
  createTenantHierarchy,
  ensureSeedLocation,
} from "@/lib/tenant/repository";
import { staffVerificationPlugin } from "@/lib/staff/verification";

const beginSend = vi.hoisted(() => vi.fn());
vi.mock("@azure/communication-email", () => ({
  EmailClient: class {
    beginSend = beginSend;
  },
}));

const email = "applicant@example.test";
const credentials = { email, password: "test-staff-password-123" };
const origin = "http://localhost:3000";
const delivery = {
  STAFF_EMAIL_ACS_ENDPOINT: "https://qos-test.communication.azure.com",
  STAFF_EMAIL_SENDER: "staff@example.test",
};

function post(path: string, body: object) {
  return getStaffAuth().handler(
    new Request(origin + "/api/staff-auth/" + path, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function latestCode(): string {
  const message = beginSend.mock.calls.at(-1)?.[0];
  expect(message?.recipients).toEqual({ to: [{ address: email }] });
  expect(message.content.plainText).not.toContain("http");
  const code = message.content.plainText.match(/\b\d{8}\b/)?.[0];
  expect(code).toBeTruthy();
  return code;
}

it("requires a sender and a trusted Azure endpoint", () => {
  expect(staffVerificationPlugin({})).toBeNull();
  expect(
    staffVerificationPlugin({ ...delivery, STAFF_EMAIL_SENDER: "" }),
  ).toBeNull();
  for (const endpoint of [
    "http://test.communication.azure.com",
    "https://test.communication.azure.com.evil.test",
  ]) {
    expect(
      staffVerificationPlugin({
        ...delivery,
        STAFF_EMAIL_ACS_ENDPOINT: endpoint,
      }),
    ).toBeNull();
  }
});

describe.skipIf(!hasIntegrationDatabase())("private staff verification", () => {
  let connection: Awaited<ReturnType<typeof resetAndMigrate>>;
  beforeAll(async () => {
    vi.stubEnv("DATABASE_URL", integrationDatabaseUrl);
    vi.stubEnv(
      "STAFF_BETTER_AUTH_SECRET",
      "testing-staff-verification-long-enough-for-auth",
    );
    vi.stubEnv("STAFF_BETTER_AUTH_URL", origin);
    for (const [key, value] of Object.entries(delivery)) vi.stubEnv(key, value);
    connection = await resetAndMigrate();
  });
  afterAll(async () => {
    closeDbConnection();
    await connection?.sql.end();
    vi.unstubAllEnvs();
  });

  it("requires mailbox proof and a signed-in request before a Quotes-only grant", async () => {
    const start = new Date(Date.now() - 1_000).toISOString();
    const { db } = connection;
    const quotes = await createTenantHierarchy(db, quotesTenantFixture());
    const other = await createTenantHierarchy(db, flowerTenantFixture());
    for (const {
      publicId,
      name,
      slug,
      timezone,
    } of quotesLocationFixtures.slice(1)) {
      await ensureSeedLocation(db, {
        tenantId: quotes.tenant.id,
        brandId: quotes.brand.id,
        publicId,
        name,
        slug,
        timezone,
      });
    }
    const signup = await post("sign-up/email", {
      ...credentials,
      name: "Applicant",
    });
    expect(signup.status).toBe(200);
    expect(signup.headers.get("set-cookie")).toBeNull();
    const first = latestCode();
    expect(await signup.text()).not.toContain(first);
    const [stored] =
      await connection.sql`select value from qos.staff_auth_verifications`;
    expect(stored.value).not.toContain(first);
    expect((await post("sign-in/email", credentials)).status).toBe(403);
    expect(beginSend).toHaveBeenCalledTimes(2);
    const otp = latestCode();
    const verify = (code: string) =>
      post("email-otp/verify-email", { email, otp: code });
    expect((await verify(first)).ok).toBe(false);
    const verified = await verify(otp);
    expect(verified.status).toBe(200);
    expect(verified.headers.get("set-cookie")).toBeNull();
    expect((await verify(otp)).ok).toBe(false);
    const login = await post("sign-in/email", credentials);
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(cookie).toContain("qos-staff.session_token=");
    const headers = { cookie, "content-type": "application/json" };
    const submitted = await requestAccess(
      new Request(origin + "/api/staff/access-requests", {
        method: "POST",
        headers,
        body: JSON.stringify({ tenantPublicId: quotes.tenant.publicId }),
      }),
    );
    expect(submitted.status).toBe(201);
    const request = await submitted.json();
    expect(request.status).toBe("pending");
    const me = new Request(origin + "/api/staff/me/memberships", { headers });
    expect((await (await myMemberships(me)).json()).memberships).toEqual([]);
    await approveQuotesRequest(db, {
      email,
      start,
      requestId: request.id,
      operator: "test-operator",
      apply: true,
    });
    const result = await (await myMemberships(me)).json();
    expect(result.memberships).toEqual([
      expect.objectContaining({
        tenantId: quotes.tenant.id,
        role: "administrator",
      }),
    ]);
    await expect(
      requireAdministratorMembership(db, other.tenant.id, result.subject),
    ).rejects.toThrow();
  });

  it("does not disclose mail provider errors or verify a user on failed delivery", async () => {
    const otherEmail = "failed@example.test";
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      beginSend.mockRejectedValueOnce(new Error("private-provider-data"));
      const response = await post("sign-up/email", {
        ...credentials,
        email: otherEmail,
        name: "Other",
      });
      const message = beginSend.mock.calls.at(-1)?.[0];
      const code = message.content.plainText.match(/\b\d{8}\b/)?.[0];
      expect(code).toBeTruthy();
      const output = [
        await response.text(),
        ...error.mock.calls,
        ...info.mock.calls,
        ...warning.mock.calls,
      ].join(" ");
      expect(output).not.toContain("private-provider-data");
      expect(output).not.toContain(code);
      expect(output).not.toContain("/verify-email?");
      expect(
        [error, info, warning].flatMap((s) => s.mock.calls).join(" "),
      ).not.toContain(otherEmail);
      const rows = await connection.sql`select id from qos.staff_auth_users
        where email = ${otherEmail} and email_verified`;
      expect(rows).toHaveLength(0);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("does not expose link verification or additional OTP flows", async () => {
    for (const path of [
      "send-verification-email",
      "sign-in/email-otp",
      "email-otp/send-verification-otp",
      "email-otp/reset-password",
      "email-otp/check-verification-otp",
      "email-otp/request-password-reset",
    ]) {
      expect((await post(path, { email })).status).toBe(404);
    }
    const oldLink = new Request(
      origin + "/api/staff-auth/verify-email?token=old",
    );
    expect((await getStaffAuth().handler(oldLink)).status).toBe(404);
    expect(
      (await requestAccess(new Request(origin, { method: "POST" }))).status,
    ).toBe(401);
  });
});
