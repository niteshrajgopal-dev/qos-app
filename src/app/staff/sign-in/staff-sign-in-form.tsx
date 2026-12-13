"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { useStaffLocale } from "@/components/staff/StaffLocaleProvider";
import { staffUiCopy } from "@/lib/staff/locale";
import { resolveStaffDestinationAfterSignIn } from "@/lib/staff/post-sign-in";
import { fetchStaffSession } from "@/lib/staff/staff-session-client";

type AuthMode = "sign-in" | "sign-up" | "verify";
const endpoints = {
  "sign-up": "/api/staff-auth/sign-up/email",
  "sign-in": "/api/staff-auth/sign-in/email",
  verify: "/api/staff-auth/email-otp/verify-email",
};

export function StaffSignInForm({
  microsoft,
  failed,
  allowSignup,
}: {
  microsoft: boolean;
  failed: boolean;
  allowSignup: boolean;
}) {
  const router = useRouter();
  const { locale, setLocale } = useStaffLocale();
  const [mode, setMode] = useState<AuthMode>("sign-in");
  const [otp, setOtp] = useState("");
  const [form, setForm] = useState({
    name: "",
    email: "",
    password: "",
  });
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(
    failed ? "Microsoft sign-in failed. Use your approved work account." : null,
  );
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetchStaffSession().then((result) => {
      if (result.ok) {
        router.replace(
          microsoft && !result.data.memberships.length
            ? "/staff/request-access"
            : resolveStaffDestinationAfterSignIn(result.data.memberships),
        );
      }
    });
  }, [router, microsoft]);

  async function redirectAfterSession() {
    const session = await fetchStaffSession();
    if (!session.ok) {
      throw new Error(session.error);
    }
    router.replace(
      resolveStaffDestinationAfterSignIn(session.data.memberships),
    );
  }

  function changeMode(next: AuthMode) {
    setOtp("");
    setForm((current) => ({ ...current, password: "" }));
    setMessage(null);
    setError(null);
    setMode(next);
  }

  async function signInWithMicrosoft() {
    setBusy(true);
    setError(null);
    try {
      const result = await fetch("/api/staff-auth/sign-in/social", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "microsoft",
          callbackURL: "/staff/sign-in",
          errorCallbackURL: "/staff/sign-in?microsoft=failed",
          disableRedirect: true,
        }),
      });
      if (!result.ok) throw new Error();
      const destination = new URL((await result.json()).url);
      if (destination.origin !== "https://login.microsoftonline.com")
        throw new Error();
      window.location.assign(destination.href);
    } catch {
      setBusy(false);
      setError("Microsoft sign-in is unavailable. Please try again.");
    }
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setMessage(null);

    const email = form.email.trim();
    const body =
      mode === "verify"
        ? { email, otp }
        : mode === "sign-in"
          ? { email, password: form.password, rememberMe: true }
          : { name: form.name, email, password: form.password };

    try {
      const response = await fetch(endpoints[mode], {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => ({}));

      if (!allowSignup && payload?.code === "EMAIL_NOT_VERIFIED") {
        throw new Error("Contact your operator to verify your staff account.");
      }
      if (
        (mode === "sign-up" && response.ok) ||
        (mode === "sign-in" && payload?.code === "EMAIL_NOT_VERIFIED")
      ) {
        changeMode("verify");
        setMessage(
          "Check your work email for an eight-digit code. It expires in five minutes. Sign in again to request another code.",
        );
        return;
      }
      if (!response.ok) {
        if (response.status === 404 || response.status >= 500) {
          throw new Error(
            "Staff authentication is unavailable. Please contact your operator.",
          );
        }
        throw new Error(
          mode === "verify"
            ? "Verification failed. Check the code or sign in again for a new one."
            : (payload?.message ?? "Staff authentication failed."),
        );
      }
      if (mode === "verify") {
        changeMode("sign-in");
        setMessage("Email verified. Sign in to request access.");
        return;
      }

      await redirectAfterSession();
    } catch (submitError) {
      setError(
        submitError instanceof Error
          ? submitError.message
          : "Staff authentication failed.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ width: "100%", maxWidth: 340, display: "grid", gap: 16 }}>
      <div>
        <h2
          style={{
            fontSize: 24,
            lineHeight: "32px",
            fontWeight: 600,
            letterSpacing: "-.015em",
          }}
        >
          {staffUiCopy(locale, "signInTitle")}
        </h2>
        <p
          style={{ fontSize: 14, color: "var(--text-secondary)", marginTop: 6 }}
        >
          {staffUiCopy(locale, "signInSubtitle")}
        </p>
      </div>

      {microsoft && mode === "sign-in" && (
        <button
          type="button"
          className="qos-btn"
          data-variant="primary"
          data-size="lg"
          data-full="true"
          disabled={busy}
          onClick={signInWithMicrosoft}
        >
          {locale === "ar"
            ? "متابعة باستخدام Microsoft"
            : "Continue with Microsoft"}
        </button>
      )}
      <form onSubmit={handleSubmit} style={{ display: "grid", gap: 16 }}>
        {mode === "sign-up" ? (
          <label className="qos-field" htmlFor="staff-name">
            <span className="qos-field-label">Name</span>
            <input
              id="staff-name"
              className="qos-input"
              value={form.name}
              onChange={(event) =>
                setForm((current) => ({ ...current, name: event.target.value }))
              }
              required
            />
          </label>
        ) : null}

        <label className="qos-field" htmlFor="staff-email">
          <span className="qos-field-label">
            {staffUiCopy(locale, "workEmail")}
          </span>
          <input
            id="staff-email"
            type="email"
            className="qos-input"
            autoComplete="username"
            readOnly={mode === "verify"}
            value={form.email}
            onChange={(event) =>
              setForm((current) => ({ ...current, email: event.target.value }))
            }
            required
          />
        </label>

        {mode === "verify" ? (
          <label className="qos-field" htmlFor="staff-otp">
            <span className="qos-field-label">Verification code</span>
            <input
              id="staff-otp"
              className="qos-input"
              autoComplete="one-time-code"
              inputMode="numeric"
              pattern="[0-9]{8}"
              maxLength={8}
              value={otp}
              onChange={(event) => setOtp(event.target.value)}
              required
            />
          </label>
        ) : (
          <label className="qos-field" htmlFor="staff-password">
            <span className="qos-field-label">
              {staffUiCopy(locale, "password")}
            </span>
            <input
              id="staff-password"
              type="password"
              className="qos-input"
              autoComplete={
                mode === "sign-in" ? "current-password" : "new-password"
              }
              value={form.password}
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  password: event.target.value,
                }))
              }
              required
              minLength={8}
            />
          </label>
        )}

        <button
          type="submit"
          className="qos-btn"
          data-variant={microsoft ? "secondary" : "primary"}
          data-size="lg"
          data-full="true"
          data-loading={busy || undefined}
          disabled={busy}
        >
          {mode === "verify"
            ? "Verify email"
            : mode === "sign-in"
              ? staffUiCopy(locale, "continue")
              : "Create account"}
        </button>
      </form>

      {error ? (
        <div className="qos-alert" data-tone="error" role="alert">
          <div className="qos-alert-body">{error}</div>
        </div>
      ) : null}

      {message ? (
        <div className="qos-alert" data-tone="success" role="status">
          <div className="qos-alert-body">{message}</div>
        </div>
      ) : null}

      <p
        style={{
          fontSize: 12,
          color: "var(--text-secondary)",
          textAlign: "center",
        }}
      >
        Trouble signing in?{" "}
        <Link href="/staff/request-access">Request staff access</Link>
        {" · "}
        <Link href="/staff/invitations/accept">Accept invitation</Link>
      </p>
      <p
        style={{
          fontSize: 12,
          color: "var(--text-tertiary)",
          textAlign: "center",
        }}
      >
        {allowSignup &&
          (mode === "sign-in" ? (
            <button
              type="button"
              className="qos-btn"
              data-variant="ghost"
              data-size="sm"
              disabled={busy}
              onClick={() => changeMode("sign-up")}
            >
              Create a local staff account
            </button>
          ) : (
            <button
              type="button"
              className="qos-btn"
              data-variant="ghost"
              data-size="sm"
              disabled={busy}
              onClick={() => changeMode("sign-in")}
            >
              Back to sign in
            </button>
          ))}
        <button
          type="button"
          className="qos-btn"
          data-variant="ghost"
          data-size="sm"
          onClick={() => setLocale(locale === "en" ? "ar" : "en")}
        >
          {locale === "en" ? "العربية" : "English"}
        </button>
      </p>
    </div>
  );
}
