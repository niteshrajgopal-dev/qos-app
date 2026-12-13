"use client";

import Link from "next/link";
import { useState } from "react";

import { staffApiFetch } from "@/lib/staff/dev-fetch";

type SubmitResponse = {
  id: string;
  tenantPublicId: string;
  status: "pending" | "approved" | "rejected";
  version: number;
  createdAt: string;
};

type StatusResponse = SubmitResponse & {
  decisionNote: string | null;
  decidedAt: string | null;
};

export function RequestAccessForm() {
  const [tenantPublicId, setTenantPublicId] = useState("ten_quotes_dev");
  const [submitted, setSubmitted] = useState<
    SubmitResponse | StatusResponse | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"submit" | "refresh" | null>(null);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setBusy("submit");
    setError(null);

    try {
      const response = await staffApiFetch("/api/staff/access-requests", {
        method: "POST",
        body: JSON.stringify({ tenantPublicId }),
      });

      const payload = (await response.json()) as SubmitResponse & {
        error?: string;
      };

      if (!response.ok) {
        throw new Error(payload.error ?? "Unable to submit access request.");
      }

      setSubmitted(payload);
    } catch (submitError) {
      setError(
        submitError instanceof Error
          ? submitError.message
          : "Unable to submit access request.",
      );
    } finally {
      setBusy(null);
    }
  }

  async function refreshStatus() {
    if (!submitted) {
      return;
    }

    setBusy("refresh");
    setError(null);

    try {
      const response = await staffApiFetch(
        `/api/staff/access-requests/${submitted.id}`,
        { cache: "no-store" },
      );

      const payload = (await response.json()) as StatusResponse & {
        error?: string;
      };

      if (!response.ok) {
        throw new Error(payload.error ?? "Unable to load request status.");
      }

      setSubmitted(payload);
    } catch (refreshError) {
      setError(
        refreshError instanceof Error
          ? refreshError.message
          : "Unable to load request status.",
      );
    } finally {
      setBusy(null);
    }
  }

  if (submitted) {
    return (
      <div className="qos-card space-y-3" data-padding="sm">
        <p className="font-medium text-zinc-900">Request submitted</p>
        <p className="break-all text-zinc-600">Request ID: {submitted.id}</p>
        <div className="space-y-2 text-zinc-700" role="status">
          <p>Current status: {submitted.status}</p>
          {submitted.status === "pending" ? (
            <p>
              Your request is waiting for approval. Select Refresh status to
              check for a decision. You only need to submit once.
            </p>
          ) : null}
          {"decisionNote" in submitted && submitted.decisionNote ? (
            <p>Decision note: {submitted.decisionNote}</p>
          ) : null}
        </div>
        {error ? (
          <p role="alert" className="qos-alert" data-tone="error">
            {error}
          </p>
        ) : null}
        {submitted.status === "pending" ? (
          <button
            type="button"
            onClick={refreshStatus}
            disabled={busy !== null}
            className="qos-btn"
            data-variant="secondary"
          >
            {busy === "refresh" ? "Refreshing…" : "Refresh status"}
          </button>
        ) : submitted.status === "approved" ? (
          <Link
            href="/staff/businesses"
            className="qos-btn"
            data-variant="primary"
          >
            Continue to QOS
          </Link>
        ) : (
          <button
            type="button"
            className="qos-btn"
            data-variant="secondary"
            onClick={() => setSubmitted(null)}
          >
            Back to request form
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <p className="text-sm text-zinc-600">
        Sign in first at{" "}
        <Link
          href="/staff/sign-in"
          className="font-medium text-zinc-900 underline"
        >
          staff sign-in
        </Link>
        . This form uses your verified staff session cookie.
      </p>

      <form onSubmit={handleSubmit} className="space-y-4">
        <label className="block space-y-2">
          <span className="text-sm font-medium text-zinc-700">
            Business public ID
          </span>
          <input
            className="qos-input"
            value={tenantPublicId}
            onChange={(event) => setTenantPublicId(event.target.value)}
            required
          />
        </label>
        <button
          type="submit"
          disabled={busy !== null}
          className="qos-btn"
          data-variant="primary"
        >
          {busy === "submit" ? "Submitting…" : "Submit request"}
        </button>
      </form>

      {error ? (
        <p className="qos-alert" data-tone="error">
          {error}
        </p>
      ) : null}
    </div>
  );
}
