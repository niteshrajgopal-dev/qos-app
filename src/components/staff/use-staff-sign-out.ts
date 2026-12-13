"use client";

import { useState } from "react";

import { signOutStaff } from "@/lib/staff/staff-session-client";

export function useStaffSignOut() {
  const [status, setStatus] = useState<"idle" | "pending" | "failed">("idle");

  async function signOut() {
    if (status === "pending") return;
    setStatus("pending");
    try {
      if (await signOutStaff()) {
        // Drop the previous account's in-memory portal state and router cache.
        window.location.replace("/staff/sign-in");
        return;
      }
    } catch {
      // A network failure leaves sign-out unconfirmed. Keep the retry visible.
    }
    setStatus("failed");
  }

  return {
    signOut,
    pending: status === "pending",
    failed: status === "failed",
    dismissError: () => setStatus("idle"),
  };
}
