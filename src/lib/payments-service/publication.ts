import { z } from "zod";

const grant = z.array(z.string().min(1).max(128)).min(1).max(128)
  .refine(values => new Set(values).size === values.length);

export const publicationEvidence = z.strictObject({
  bindingId: z.uuid(), destinationId: z.uuid(),
  inboxUrl: z.string().max(2048).regex(/^https:\/\/[a-z0-9.-]+\/api\/webhooks\/payments$/),
  operations: grant, methods: grant, currencies: grant, capabilities: grant,
}).refine(value =>
  ["initiate", "authenticate_callback", "retrieve", "reconcile", "refund"].every(op => value.operations.includes(op)) &&
  value.methods.includes("card") && value.currencies.includes("AED") &&
  value.capabilities.includes("hosted_redirect") && value.capabilities.includes("partial_refund"));

type Policy = {
  publication?: z.infer<typeof publicationEvidence>;
  returnUrl: string;
  cancelUrl: string;
};

export function expectedPublication(
  merchant: { applicationId: string; merchantId: string },
  route: { providerAccountId: string; bindingVersion: number },
  policy: Policy,
) {
  const evidence = policy.publication;
  if (!evidence) return null;
  return {
    application_id: merchant.applicationId, merchant_id: merchant.merchantId,
    mode: "sandbox" as const, provider_account_id: route.providerAccountId,
    binding_id: evidence.bindingId, config_version: route.bindingVersion,
    success_url: policy.returnUrl, cancel_url: policy.cancelUrl,
    destination_id: evidence.destinationId, endpoint_url: evidence.inboxUrl,
    operations: evidence.operations, currencies: evidence.currencies,
    methods: evidence.methods, capabilities: evidence.capabilities,
  };
}

export type ExpectedPublication = NonNullable<ReturnType<typeof expectedPublication>>;
