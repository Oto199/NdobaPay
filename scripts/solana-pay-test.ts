// Calls the Guard's Solana rail directly: pays USDC on DEVNET to the Milano supplier, then retries with the
// same idempotency key to prove a retry never pays twice.
//   npm run solana:pay-test            # 1 USDC
//   npm run solana:pay-test -- 0.25    # custom amount
//
// Recipient: env MILANO_SOLANA_ADDRESS, or the public key from keys/milano-devnet.json.

import { existsSync } from "node:fs";
import { loadKeypair, solanaRail } from "../services/guard/rails/solana.js";
import { RailError } from "../services/guard/rails/types.js";

const MILANO_KEYPAIR = process.env.MILANO_SOLANA_KEYPAIR || "keys/milano-devnet.json";

function milanoAddress(): string {
  if (process.env.MILANO_SOLANA_ADDRESS) return process.env.MILANO_SOLANA_ADDRESS;
  if (existsSync(MILANO_KEYPAIR)) return loadKeypair(MILANO_KEYPAIR).publicKey.toBase58();
  throw new Error("No recipient: set MILANO_SOLANA_ADDRESS or run `npm run solana:setup`.");
}

async function main() {
  const amount = Number(process.argv[2] ?? "1");
  const payTo = milanoAddress();
  const reference = `test_chk_${Date.now()}`;
  const idempotencyKey = `pay_test_${Date.now()}`;

  console.log(`Paying ${amount} USDC on Solana Devnet → ${payTo}`);
  console.log(`memo (reference): ${reference}\n`);

  const first = await solanaRail.pay({ amount, currency: "USDC", payTo, reference, idempotencyKey });
  console.log(`✅ paid. signature: ${first.txRef}`);
  console.log(`   ${first.explorerUrl}\n`);

  // Same idempotency key again, as the Guard does on a retry: must return the same signature, no new transfer.
  const retry = await solanaRail.pay({ amount, currency: "USDC", payTo, reference, idempotencyKey });
  if (retry.txRef !== first.txRef) throw new Error(`idempotency broken: retry produced a new tx ${retry.txRef}`);
  console.log(`✅ retry with the same idempotency key returned the same signature (no double payment)`);
}

main().catch((e) => {
  const tag = e instanceof RailError ? `RailError (retryable=${e.retryable})` : "Error";
  console.error(`✗ ${tag}: ${(e as Error).message}`);
  process.exit(1);
});
