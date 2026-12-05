// Merchant-side payment verification and refunds, per rail.
// The merchant NEVER trusts the buyer's word: it checks the payment with the rail itself.

import { config } from "../../packages/shared/config.js";
import { http } from "../../packages/shared/http.js";
import type { Checkout, PaymentProof, Supplier } from "../../packages/shared/types.js";

export type VerifyResult = { ok: true } | { ok: false; reason: string };
export type RefundResult = { ok: true; refundTxRef: string } | { ok: false; reason: string };

type BankPayment = {
  paymentId: string;
  status: string;
  amount: number;
  payeeAccount: string;
  reference: string;
};

async function verifyTbc(proof: PaymentProof, checkout: Checkout): Promise<VerifyResult> {
  // MOCK bank. With TBC sandbox access, replace this call with the sandbox "get payment" endpoint.
  try {
    const p = await http<BankPayment>(`${config.bankUrl}/v1/payments/${encodeURIComponent(proof.txRef)}`);
    if (p.status !== "succeeded") return { ok: false, reason: `bank payment status is ${p.status}` };
    if (Math.abs(p.amount - checkout.total) > 0.005) return { ok: false, reason: "amount does not match checkout" };
    if (p.payeeAccount !== checkout.paymentRequirements.payTo) return { ok: false, reason: "paid to the wrong account" };
    if (p.reference !== checkout.id) return { ok: false, reason: "payment reference does not match checkout" };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `could not verify with bank: ${(e as Error).message}` };
  }
}

async function verifySolana(_proof: PaymentProof, _checkout: Checkout): Promise<VerifyResult> {
  // TODO(Claude A): fetch the Devnet transaction by signature and check:
  //   USDC (mint = paymentRequirements.asset) transferred to paymentRequirements.payTo,
  //   amount == checkout.total, memo == checkout.id, transaction confirmed.
  return { ok: false, reason: "solana verification not implemented yet (Claude A)" };
}

async function refundTbc(txRef: string, amount: number): Promise<RefundResult> {
  try {
    await http(`${config.bankUrl}/v1/payments/${encodeURIComponent(txRef)}/refund`, { body: { amount } });
    return { ok: true, refundTxRef: txRef };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

async function refundSolana(_txRef: string, _amount: number, _supplier: Supplier): Promise<RefundResult> {
  // TODO(Claude A): send USDC from the supplier's Devnet wallet back to the payer, return the signature.
  return { ok: false, reason: "solana refund not implemented yet (Claude A)" };
}

export function verifyPayment(proof: PaymentProof, checkout: Checkout): Promise<VerifyResult> {
  if (proof.rail !== checkout.paymentRequirements.rail)
    return Promise.resolve({ ok: false, reason: "wrong payment rail for this checkout" });
  return proof.rail === "tbc" ? verifyTbc(proof, checkout) : verifySolana(proof, checkout);
}

export function refundPayment(proof: PaymentProof, amount: number, supplier: Supplier): Promise<RefundResult> {
  return proof.rail === "tbc" ? refundTbc(proof.txRef, amount) : refundSolana(proof.txRef, amount, supplier);
}
