/**
 * Unipile errors follow RFC 7807: {object:"Error", type:"api/..."|"provider/...", status, title, detail}.
 *
 * For outbound (mutating) calls we classify the outcome:
 *  - "not_sent": we are certain nothing reached LinkedIn (4xx, api/too_many_requests).
 *  - "unknown":  the request may have been executed (timeout, network drop, 5xx).
 *                Such jobs MUST be reconciled before any new attempt.
 */
export type SendOutcome = "not_sent" | "unknown";

export class UnipileError extends Error {
  readonly status: number;
  readonly type: string;
  readonly detail?: string;
  readonly retryAfterSeconds?: number;
  readonly outcome: SendOutcome;

  constructor(args: { status: number; type: string; message: string; detail?: string; retryAfterSeconds?: number; outcome?: SendOutcome }) {
    super(args.message);
    this.name = "UnipileError";
    this.status = args.status;
    this.type = args.type;
    this.detail = args.detail;
    this.retryAfterSeconds = args.retryAfterSeconds;
    this.outcome = args.outcome ?? classifyOutcome(args.status, args.type);
  }

  /** Account must be re-authenticated (hosted-auth reconnect). */
  get isAuthError() {
    return this.type === "provider/invalid_authorization" || this.type === "api/expired_authorization";
  }

  /** Account cannot be used at all right now (locked subscription / restricted). */
  get isAccountBlocked() {
    return this.type === "api/inactive_subscription" || this.type === "api/account_restricted";
  }

  /** LinkedIn-side throttling: slow down sharply for this account. */
  get isProviderThrottle() {
    return this.type === "provider/too_many_requests" || (this.status === 422 && /cannot_resend_yet/.test(`${this.type} ${this.detail ?? ""}`));
  }

  /** Unipile-side throttle (request never reached LinkedIn). */
  get isUnipileThrottle() {
    return this.type === "api/too_many_requests";
  }

  get isNotFound() {
    return this.status === 404;
  }

  get isConflict() {
    return this.status === 409;
  }

  get isTransient() {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

export function classifyOutcome(status: number, type: string): SendOutcome {
  if (status === 0) return "unknown"; // network error / timeout
  if (type === "api/too_many_requests") return "not_sent";
  if (status >= 500) return "unknown";
  return "not_sent";
}

export function describeUnipileError(e: unknown): string {
  if (e instanceof UnipileError) return `${e.type} (${e.status}): ${e.detail || e.message}`;
  if (e instanceof Error) return e.message;
  return String(e);
}
