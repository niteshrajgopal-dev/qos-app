import { EmailClient } from "@azure/communication-email";
import { ManagedIdentityCredential } from "@azure/identity";
import { emailOTP } from "better-auth/plugins/email-otp";

import type { EnvSource } from "@/lib/env";

const endpointPattern =
  /^https:\/\/[a-z0-9][a-z0-9-]*\.communication\.azure\.com\/?$/i;

function mailSettings(env: EnvSource) {
  const endpoint = env.STAFF_EMAIL_ACS_ENDPOINT?.trim();
  const senderAddress = env.STAFF_EMAIL_SENDER?.trim();
  if (
    !endpoint ||
    !endpointPattern.test(endpoint) ||
    !senderAddress ||
    !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(senderAddress)
  ) {
    return null;
  }

  return { endpoint, senderAddress };
}

export function staffEmailAvailable() {
  return !!mailSettings(process.env);
}

export function staffVerificationPlugin(env: EnvSource = process.env) {
  const settings = mailSettings(env);
  if (!settings) return null;
  const { endpoint, senderAddress } = settings;
  const clientId = env.STAFF_EMAIL_MANAGED_IDENTITY_CLIENT_ID?.trim();
  const client = new EmailClient(
    endpoint,
    clientId
      ? new ManagedIdentityCredential({ clientId })
      : new ManagedIdentityCredential(),
  );
  const plugin = emailOTP({
    overrideDefaultEmailVerification: true,
    disableSignUp: true,
    storeOTP: "hashed",
    otpLength: 8,
    allowedAttempts: 3,
    expiresIn: 300,
    async sendVerificationOTP({ email, otp, type }) {
      if (type !== "email-verification")
        throw new Error("Unsupported verification purpose.");
      try {
        // Only queue the message. Never pass provider responses or exceptions to auth logs.
        await client.beginSend(
          {
            senderAddress,
            recipients: { to: [{ address: email }] },
            content: {
              subject: "Verify your QOS staff account",
              plainText: [
                `Your verification code is ${otp}. It expires in five minutes.`,
                "Enter it only on the QOS staff page where you created your account.",
                "If you did not request this code, ignore this message. Never share the code.",
              ].join("\n\n"),
            },
          },
          { abortSignal: AbortSignal.timeout(10_000) },
        );
      } catch {
        throw new Error("Staff verification delivery unavailable.");
      }
    },
  });

  // Sending is internal to registration and password sign-in. Do not add
  // passwordless login, reset, change-email, check-code or public send routes.
  return {
    ...plugin,
    endpoints: { verifyEmailOTP: plugin.endpoints.verifyEmailOTP },
  };
}
