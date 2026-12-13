import { createHash } from "node:crypto";

import { APIError, createAuthMiddleware } from "better-auth/api";
import {
  genericOAuth,
  microsoftEntraId,
} from "better-auth/plugins/generic-oauth";
import { decodeJwt } from "jose";
import { z } from "zod";

import type { EnvSource } from "@/lib/env";

export const staffEntraIdentity = z.object({
  QOS_ENVIRONMENT: z.literal("dev"),
  STAFF_ENTRA_TENANT_ID: z.guid().toLowerCase(),
  STAFF_ENTRA_CLIENT_ID: z.guid().toLowerCase(),
  STAFF_ENTRA_USER_ID: z.guid().toLowerCase(),
  QUOTES_DEV_ADMIN_EMAIL: z.string().trim().toLowerCase().pipe(z.email()),
});

export function entraAccountId(settings: z.infer<typeof staffEntraIdentity>) {
  // A different tenant, registration or person must never inherit this binding.
  const key = [
    settings.STAFF_ENTRA_TENANT_ID,
    settings.STAFF_ENTRA_CLIENT_ID,
    settings.STAFF_ENTRA_USER_ID,
  ].join(":");
  return "entra:" + createHash("sha256").update(key).digest("hex");
}

const configSchema = staffEntraIdentity.extend({
  STAFF_BETTER_AUTH_URL: z.literal(
    "https://ca-qos-dev-api.gentleplant-cc8574e8.uaenorth.azurecontainerapps.io",
  ),
  STAFF_ENTRA_CLIENT_SECRET: z.string().trim().min(1),
});

// A partial rollout must never silently select the generic OAuth providers
// or reopen public registration if a credential or setting is missing.
export function staffEntraRequested(env: EnvSource = process.env) {
  return [
    env.STAFF_ENTRA_CLIENT_ID,
    env.STAFF_ENTRA_TENANT_ID,
    env.STAFF_ENTRA_USER_ID,
    env.STAFF_ENTRA_CLIENT_SECRET,
  ].some((value) => !!value?.trim());
}

export function readStaffEntra(env: EnvSource = process.env) {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) return null;
  const cfg = parsed.data;
  return {
    tenantId: cfg.STAFF_ENTRA_TENANT_ID,
    clientId: cfg.STAFF_ENTRA_CLIENT_ID,
    clientSecret: cfg.STAFF_ENTRA_CLIENT_SECRET,
    userId: cfg.STAFF_ENTRA_USER_ID,
    email: cfg.QUOTES_DEV_ADMIN_EMAIL,
    accountId: entraAccountId(cfg),
  };
}

// Only the server controls the authorization request. In particular, reject
// browser-provided tokens, extra permissions and alternative return URLs.
export const staffEntraGuard = createAuthMiddleware(async (ctx) => {
  if (ctx.path !== "/sign-in/social") return;
  const request = z.strictObject({
    provider: z.literal("microsoft"),
    callbackURL: z.literal("/staff/sign-in"),
    errorCallbackURL: z.literal("/staff/sign-in?microsoft=failed"),
    disableRedirect: z.literal(true),
  });
  if (!request.safeParse(ctx.body).success) {
    throw new APIError("BAD_REQUEST", {
      message: "Invalid staff sign-in request.",
    });
  }
});

export function staffEntraPlugin(
  config: NonNullable<ReturnType<typeof readStaffEntra>>,
) {
  const { tenantId, clientId, clientSecret, userId, accountId, email } = config;
  return genericOAuth({
    config: [
      {
        ...microsoftEntraId({
          tenantId,
          clientId,
          clientSecret,
          scopes: ["openid", "profile"],
        }),
        providerId: "microsoft",
        pkce: true,
        requireIdTokenVerification: true,
        disableProviderLogout: true,
        // Better Auth verifies the discovery JWKS, issuer, audience, expiry
        // and the authorization request nonce before calling this mapper.
        async getUserInfo(tokens) {
          if (!tokens.idToken) return null;
          const claims = decodeJwt(tokens.idToken);
          if (
            claims.iss !==
              `https://login.microsoftonline.com/${tenantId}/v2.0` ||
            claims.aud !== clientId ||
            claims.tid !== tenantId ||
            claims.oid !== userId ||
            !claims.sub ||
            !claims.nonce
          )
            return null;
          // The approved address labels the staff record. Directory identity
          // proves sign-in without making any claim about mailbox ownership.
          return {
            id: accountId,
            name:
              typeof claims.name === "string" ? claims.name : "Quotes staff",
            email,
            emailVerified: false,
          };
        },
        accountSubject: ({ profile }) => String(profile.id ?? ""),
      },
    ],
  });
}
