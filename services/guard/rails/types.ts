// Rail interface shared by all payment rails.

import type { Currency, Rail } from "../../../packages/shared/types.js";

export type PayRequest = {
  amount: number;
  currency: Currency;
  payTo: string;
  /** Must be attached to the payment (bank reference / Solana memo). = checkout id */
  reference: string;
  /** Same key on every retry, so a retry can never pay twice. */
  idempotencyKey: string;
};
export type PayResult = { txRef: string; explorerUrl?: string };

export class RailError extends Error {
  constructor(
    message: string,
    /** true = safe to retry with the same idempotency key (timeouts, 5xx). false = final (declined). */
    public retryable: boolean,
  ) {
    super(message);
  }
}

export interface PaymentRail {
  readonly name: Rail;
  readonly network: string;
  pay(req: PayRequest): Promise<PayResult>;
}
