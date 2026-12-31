import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";

import { db } from "@/db";
import {
  staffAuthAccounts,
  staffAuthSessions,
  staffAuthUsers,
  staffAuthVerifications,
} from "@/db/schema";
import { allowStaffSessionCreate } from "@/lib/staff/credential-guard";
import {
  readStaffEntra,
  staffEntraPlugin,
  staffEntraRequested,
  staffEntraGuard,
} from "@/lib/staff/entra";
import { staffVerificationPlugin } from "@/lib/staff/verification";
import { readStaffAuthConfig } from "@/lib/staff/config";

type StaffAuth = ReturnType<typeof betterAuth>;

let staffAuthInstance: StaffAuth | undefined;

export function getStaffAuth(): StaffAuth {
  if (staffAuthInstance) {
    return staffAuthInstance;
  }

  const config = readStaffAuthConfig();
  const entra = readStaffEntra();
  const restricted = staffEntraRequested();
  const verification = restricted ? null : staffVerificationPlugin();

  staffAuthInstance = betterAuth({
    secret: config.secret,
    baseURL: config.baseUrl,
    basePath: "/api/staff-auth",
    trustedOrigins: config.trustedOrigins,
    appName: "QOS Staff",
    advanced: {
      cookiePrefix: "qos-staff",
      database: {
        validateSchema: false,
      },
    },
    database: drizzleAdapter(db, {
      provider: "pg",
      schemaName: "qos",
      schema: {
        staff_auth_users: staffAuthUsers,
        staff_auth_sessions: staffAuthSessions,
        staff_auth_accounts: staffAuthAccounts,
        staff_auth_verifications: staffAuthVerifications,
      },
    }),
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
    },
    // Retire previously logged link tokens. Existing verified sign-ins
    // continue to work even if the delivery service is not configured.
    disabledPaths: [
      "/verify-email",
      "/send-verification-email",
      ...(!verification ? ["/sign-up/email"] : []),
      ...(restricted
        ? [
            "/link-social",
            "/unlink-account",
            "/get-access-token",
            "/refresh-token",
            "/account-info",
          ]
        : []),
    ],
    plugins: entra
      ? [staffEntraPlugin(entra)]
      : verification
        ? [verification]
        : [],
    hooks: entra ? { before: staffEntraGuard } : undefined,
    databaseHooks: {
      session: {
        create: {
          // Disabled or concurrently rotated credentials must not gain a
          // session through any sign-in method, including linked social.
          before: async (session, context) => {
            if (!(await allowStaffSessionCreate(session.userId, context))) {
              return false;
            }
          },
        },
      },
      ...(entra
        ? {
            account: {
              create: {
                before: async (account) => {
                  if (
                    account.providerId !== "microsoft" ||
                    account.accountId !== entra.accountId
                  )
                    return false;
                  // QOS needs a stable identity only. Do not retain Graph or ID tokens.
                  return {
                    data: {
                      ...account,
                      accessToken: null,
                      refreshToken: null,
                      idToken: null,
                    },
                  };
                },
              },
            },
          }
        : {}),
    },
    emailVerification: {
      sendOnSignUp: !!verification,
      sendOnSignIn: !!verification,
      autoSignInAfterVerification: false,
    },
    socialProviders: restricted
      ? {}
      : {
          ...(config.googleClientId && config.googleClientSecret
            ? {
                google: {
                  clientId: config.googleClientId,
                  clientSecret: config.googleClientSecret,
                },
              }
            : {}),
          ...(config.microsoftClientId && config.microsoftClientSecret
            ? {
                microsoft: {
                  clientId: config.microsoftClientId,
                  clientSecret: config.microsoftClientSecret,
                },
              }
            : {}),
        },
    session: {
      modelName: "staff_auth_sessions",
      expiresIn: config.sessionMaxAgeSeconds,
    },
    user: {
      modelName: "staff_auth_users",
    },
    account: {
      modelName: "staff_auth_accounts",
      ...(restricted
        ? { accountLinking: { enabled: false }, updateAccountOnSignIn: false }
        : {}),
    },
    verification: {
      modelName: "staff_auth_verifications",
    },
  }) as StaffAuth;

  return staffAuthInstance;
}
