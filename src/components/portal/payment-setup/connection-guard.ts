import type { PaymentSetup } from "@/lib/payments-settings/setup";

export const PAYMENT_CONNECTION_UNCONFIRMED_NOTICE =
  "Provider access not verified. Payments readiness is unconfirmed. Review the connection details for this store.";

/** Recorded QOS binding is not live provider access. Any of these leaves access unconfirmed. */
export function paymentConnectionUnconfirmed(data: Pick<PaymentSetup, "connection" | "current">): boolean {
  const { connection, current } = data;
  return (
    connection.bindingVersion == null ||
    !current.operator.providerAccountId ||
    !connection.applicationMatches ||
    !connection.inboxConfigured
  );
}
