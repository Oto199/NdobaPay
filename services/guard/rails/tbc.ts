// Georgian bank rail. Currently talks to the MOCK bank (services/bank-mock).
// If TBC sandbox access is granted: implement the same `pay()` against the TBC sandbox API here.

import { config } from "../../../packages/shared/config.js";
import type { PaymentRail, PayRequest } from "./types.js";
import { RailError } from "./types.js";

export const tbcRail: PaymentRail = {
  name: "tbc",
  network: "tbc-mock",
  async pay(req: PayRequest) {
    if (req.currency !== "GEL") throw new RailError("bank rail only supports GEL", false);
    let res: Response;
    try {
      res = await fetch(`${config.bankUrl}/v1/payments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          payerAccount: config.cafeBankAccount,
          payeeAccount: req.payTo,
          amount: req.amount,
          currency: "GEL",
          reference: req.reference,
          idempotencyKey: req.idempotencyKey,
        }),
        signal: AbortSignal.timeout(4000),
      });
    } catch (e) {
      throw new RailError(`bank unreachable or timed out: ${(e as Error).message}`, true);
    }
    const body = (await res.json().catch(() => ({}))) as { paymentId?: string; status?: string; declineReason?: string; error?: string };
    if (res.status >= 500) throw new RailError(`bank error ${res.status}: ${body.error ?? ""}`, true);
    if (body.status === "declined") throw new RailError(`declined: ${body.declineReason}`, false);
    if (!res.ok || !body.paymentId) throw new RailError(`bank rejected payment: ${body.error ?? res.status}`, false);
    return { txRef: body.paymentId };
  },
};
