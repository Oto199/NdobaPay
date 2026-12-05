// Solana Devnet USDC rail. OWNER: Claude A.
//
// TODO(Claude A):
//  - Load the Guard's Devnet keypair (env GUARD_SOLANA_KEYPAIR, never committed).
//  - Transfer `req.amount` USDC (mint = env USDC_DEVNET_MINT) to `req.payTo`
//    with a Memo instruction containing `req.reference` (the checkout id).
//  - Idempotency: before sending, look for an existing confirmed tx with the same memo from our wallet
//    (or keep a local idempotencyKey -> signature map) so a retry never pays twice.
//  - Return { txRef: signature, explorerUrl: `https://explorer.solana.com/tx/${signature}?cluster=devnet` }.
//  - Throw RailError(msg, true) for RPC timeouts / blockhash expiry, RailError(msg, false) for insufficient funds.
//  - Optional (x402): a real x402 client/facilitator instead of a plain transfer, if a mentor recommends one.

import type { PaymentRail } from "./types.js";
import { RailError } from "./types.js";

export const solanaRail: PaymentRail = {
  name: "solana",
  network: "solana-devnet",
  async pay() {
    throw new RailError("Solana rail not implemented yet (Claude A)", false);
  },
};
