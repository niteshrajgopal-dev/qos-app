import { afterEach, describe, expect, it, vi } from "vitest";

import { signOutStaff } from "@/lib/staff/staff-session-client";

describe("staff sign-out", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("posts JSON with the current cookies and checks for an absent session without caching", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ success: true }))
      .mockResolvedValueOnce(
        Response.json({ field: "session" }, { status: 401 }),
      );
    vi.stubGlobal("fetch", send);

    expect(await signOutStaff()).toBe(true);
    expect(send).toHaveBeenNthCalledWith(
      1,
      "/api/staff-auth/sign-out",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        body: "{}",
        redirect: "error",
      }),
    );
    expect(
      new Headers(send.mock.calls[0][1]?.headers).get("content-type"),
    ).toBe("application/json");
    expect(send).toHaveBeenNthCalledWith(
      2,
      "/api/staff/me/memberships",
      expect.objectContaining({
        cache: "no-store",
        credentials: "include",
        redirect: "error",
      }),
    );
  });

  it.each([
    [415, { code: "UNSUPPORTED_MEDIA_TYPE" }],
    [500, { success: true }],
    [200, { success: false }],
  ] as const)("rejects an unsuccessful sign-out (%i)", async (status, body) => {
    const send = vi.fn().mockResolvedValueOnce(Response.json(body, { status }));
    vi.stubGlobal("fetch", send);
    expect(await signOutStaff()).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    [200, { memberships: [] }],
    [401, { field: "emailVerified" }],
    [503, { error: "Unavailable" }],
  ] as const)(
    "keeps the user on the page when session termination is unconfirmed (%i)",
    async (status, body) => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValueOnce(Response.json({ success: true }))
          .mockResolvedValueOnce(Response.json(body, { status })),
      );
      expect(await signOutStaff()).toBe(false);
    },
  );
});
