type CheckoutConflictCode =
  | "payment_open"
  | "already_paid"
  | "quote_expired"
  | "basket_version_conflict"
  | "quote_version_conflict"
  | "conflicting_operation"
  | "unsupported_currency";

export class CheckoutConflictError extends Error {
  readonly statusCode = 409;
  readonly code: CheckoutConflictCode;
  readonly field: string;
  readonly paymentAttemptPublicId?: string;
  readonly quotePublicId?: string;
  readonly blockingBasketVersion?: number;

  constructor(
    code: CheckoutConflictCode,
    message: string,
    field: string,
    attempt?: { paymentAttemptPublicId: string; quotePublicId: string; blockingBasketVersion?: number },
  ) {
    super(message);
    this.name = "CheckoutConflictError";
    this.code = code;
    this.field = field;
    this.paymentAttemptPublicId = attempt?.paymentAttemptPublicId;
    this.quotePublicId = attempt?.quotePublicId;
    this.blockingBasketVersion = attempt?.blockingBasketVersion;
  }
}
