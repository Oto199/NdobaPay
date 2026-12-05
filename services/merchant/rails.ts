// Merchant-side payment verification and refunds, per rail.
// The merchant NEVER trusts the buyer's word: it checks the payment with the rail itself.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  getMint,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import bs58 from "bs58";
import { config } from "../../packages/shared/config.js";
import { http } from "../../packages/shared/http.js";
import { BisClient, bisCredsFromEnv, SANDBOX_PAYEE, SANDBOX_PAYER } from "../../packages/shared/tbc-bis.js";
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

// ---------- TBC Bank API (BIS) ----------
// The seller asks the bank itself, with ITS OWN credentials (MERCHANT_TBC_CLIENT_ID/SECRET; for the demo it may
// fall back to the same sandbox app as the Guard: TBC_CLIENT_ID/SECRET).
const TBC_TX_PREFIX = "tbcbis:";
let sellerBank: BisClient | undefined;
function sellerTbc(): BisClient | undefined {
  const creds = bisCredsFromEnv("MERCHANT_TBC") ?? bisCredsFromEnv("TBC");
  if (!creds) return undefined;
  return (sellerBank ??= new BisClient(creds));
}

async function verifyTbcApi(proof: PaymentProof): Promise<VerifyResult> {
  const api = sellerTbc();
  if (!api) return { ok: false, reason: "TBC API payment, but this seller has no TBC API credentials to verify it" };
  try {
    const st = await api.transferStatus(proof.txRef.slice(TBC_TX_PREFIX.length));
    if (st.state !== "done") return { ok: false, reason: `TBC transfer status is ${st.bankStatus}` };
    // LIMIT: the status endpoint returns only the status. A live seller would also match amount + reference in
    // its own account movements (BIS Accounts API); TBC's mocked sandbox has only fixed demo movements.
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `could not verify with TBC: ${(e as Error).message}` };
  }
}

async function refundTbcApi(txRef: string, amount: number): Promise<RefundResult> {
  const api = sellerTbc();
  if (!api) return { ok: false, reason: "no TBC API credentials for refunds" };
  const transferId = txRef.slice(TBC_TX_PREFIX.length);
  try {
    // BIS has no "refund": the seller sends the money back with a new transfer (sandbox: between TBC's test accounts).
    const st = await api.payOnce({
      externalId: `refund_${transferId}`,
      debitAccount: api.isSandbox ? SANDBOX_PAYEE : process.env.MERCHANT_TBC_ACCOUNT || SANDBOX_PAYEE,
      creditAccount: api.isSandbox ? SANDBOX_PAYER : process.env.MERCHANT_TBC_REFUND_TO || config.cafeBankAccount,
      amount,
      currency: "GEL",
      description: `Ndoba refund ${transferId}`,
    });
    if (st.state === "failed") return { ok: false, reason: `TBC refund transfer ${st.bankStatus}${st.reason ? `: ${st.reason}` : ""}` };
    return { ok: true, refundTxRef: `${TBC_TX_PREFIX}${st.transferId}` };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

async function verifyTbc(proof: PaymentProof, checkout: Checkout): Promise<VerifyResult> {
  if (proof.txRef.startsWith(TBC_TX_PREFIX)) return verifyTbcApi(proof);
  // MOCK bank.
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

// ---------- Solana Devnet (USDC) ----------
// Self-contained on purpose: the supplier never shares code or keys with the Guard (separate components).

const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const solanaRpcUrl = () => process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
const supplierKeypairPath = () => process.env.MILANO_SOLANA_KEYPAIR || "keys/milano-devnet.json";
let solConn: Connection | undefined;
const solana = () => (solConn ??= new Connection(solanaRpcUrl(), "confirmed"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function toBaseUnits(amount: number, decimals: number): bigint {
  const [whole, frac = ""] = amount.toFixed(decimals).split(".");
  return BigInt(whole + frac.padEnd(decimals, "0"));
}

async function verifySolana(proof: PaymentProof, checkout: Checkout): Promise<VerifyResult> {
  const req = checkout.paymentRequirements;
  try {
    // 1. The transaction must exist and be confirmed. Retry briefly: an RPC node can lag a second behind the payer's.
    let tx = null;
    for (let i = 0; i < 4 && !tx; i++) {
      tx = await solana().getParsedTransaction(proof.txRef, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      if (!tx) await sleep(1000);
    }
    if (!tx || !tx.meta) return { ok: false, reason: "transaction not found or not confirmed on Solana Devnet" };
    if (tx.meta.err) return { ok: false, reason: `transaction failed on-chain: ${JSON.stringify(tx.meta.err)}` };

    // 2. The memo must equal this checkout's id. This also binds a signature to ONE checkout,
    //    so it can't be reused for another order, even after a restart.
    const memos = tx.transaction.message.instructions
      .filter((ix) => ix.programId.equals(MEMO_PROGRAM_ID))
      .map((ix) => ("parsed" in ix ? String(ix.parsed) : ""));
    if (!memos.includes(checkout.id)) return { ok: false, reason: `memo does not match checkout ${checkout.id}` };

    // 3. The recipient's balance of the required mint must have grown by exactly checkout.total.
    //    Reading balance changes (not instruction fields) checks the real effect of the transaction.
    const mint = req.asset;
    const owned = (list: typeof tx.meta.postTokenBalances) =>
      (list ?? []).find((b) => b.mint === mint && b.owner === req.payTo);
    const post = owned(tx.meta.postTokenBalances);
    if (!post) return { ok: false, reason: `no ${mint} received by ${req.payTo}` };
    const pre = owned(tx.meta.preTokenBalances);
    const received = BigInt(post.uiTokenAmount.amount) - BigInt(pre?.uiTokenAmount.amount ?? "0");
    const expected = toBaseUnits(checkout.total, post.uiTokenAmount.decimals);
    if (received !== expected) {
      const human = Number(received) / 10 ** post.uiTokenAmount.decimals;
      return { ok: false, reason: `amount does not match checkout: received ${human}, expected ${checkout.total}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `could not verify on Solana: ${(e as Error).message}` };
  }
}

// Refund idempotency: original payment signature -> refund attempt. Saved BEFORE sending, so a retried
// refund waits for the earlier transaction instead of sending the money back twice.
type RefundAttempt = { signature: string; blockhash: string; lastValidBlockHeight: number; state: "sent" | "confirmed" };
const refundStorePath = () => join(config.dataDir, "solana-refunds.json");
const readRefunds = (): Record<string, RefundAttempt> =>
  existsSync(refundStorePath()) ? JSON.parse(readFileSync(refundStorePath(), "utf8")) : {};
function saveRefund(paymentSig: string, a: RefundAttempt) {
  const path = refundStorePath();
  mkdirSync(dirname(path), { recursive: true });
  const all = readRefunds();
  all[paymentSig] = a;
  writeFileSync(`${path}.tmp`, JSON.stringify(all, null, 2));
  renameSync(`${path}.tmp`, path);
}

/** confirmed | expired (never landed, safe to resend) */
async function waitForRefund(a: RefundAttempt): Promise<"confirmed" | "expired"> {
  try {
    const r = await solana().confirmTransaction(a, "confirmed");
    if (r.value.err) throw new Error(`refund transaction failed on-chain: ${JSON.stringify(r.value.err)}`);
    return "confirmed";
  } catch (e) {
    const status = (await solana().getSignatureStatus(a.signature, { searchTransactionHistory: true })).value;
    if (status?.confirmationStatus && !status.err) return "confirmed";
    if (/block height exceeded|expired/i.test((e as Error).message)) return "expired";
    throw e;
  }
}
async function refundTbc(txRef: string, amount: number): Promise<RefundResult> {
  if (txRef.startsWith(TBC_TX_PREFIX)) return refundTbcApi(txRef, amount);
  try {
    await http(`${config.bankUrl}/v1/payments/${encodeURIComponent(txRef)}/refund`, { body: { amount } });
    return { ok: true, refundTxRef: txRef };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

async function refundSolana(txRef: string, amount: number, supplier: Supplier): Promise<RefundResult> {
  try {
    // Already refunded (or a refund is in flight) for this payment? Never send the money back twice.
    const previous = readRefunds()[txRef];
    if (previous) {
      if (previous.state === "confirmed") return { ok: true, refundTxRef: previous.signature };
      if ((await waitForRefund(previous)) === "confirmed") {
        saveRefund(txRef, { ...previous, state: "confirmed" });
        return { ok: true, refundTxRef: previous.signature };
      }
    }

    // The supplier's own wallet signs the refund. Its key must match the address the supplier is paid at.
    const path = supplierKeypairPath();
    if (!existsSync(path)) return { ok: false, reason: `supplier Solana keypair not found (${path})` };
    const supplierKey = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8")) as number[]));
    if (supplierKey.publicKey.toBase58() !== supplier.payTo)
      return { ok: false, reason: "supplier keypair does not match the supplier's payTo address" };

    // Refund to the exact token account the payment came from, read from the original transaction.
    const original = await solana().getParsedTransaction(txRef, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    if (!original?.meta) return { ok: false, reason: "original payment not found on Solana Devnet" };
    const transfer = original.transaction.message.instructions.find(
      (ix) => "parsed" in ix && ix.program === "spl-token" && ["transferChecked", "transfer"].includes(ix.parsed?.type),
    );
    const info = transfer && "parsed" in transfer ? (transfer.parsed.info as { source: string; mint?: string }) : undefined;
    if (!info) return { ok: false, reason: "no token transfer found in the original payment" };
    const mint = new PublicKey(info.mint ?? process.env.USDC_DEVNET_MINT ?? "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
    const payerTokenAccount = new PublicKey(info.source);

    const mintInfo = await getMint(solana(), mint, "confirmed", TOKEN_PROGRAM_ID);
    const fromAta = getAssociatedTokenAddressSync(mint, supplierKey.publicKey);
    const { blockhash, lastValidBlockHeight } = await solana().getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: supplierKey.publicKey, blockhash, lastValidBlockHeight }).add(
      createTransferCheckedInstruction(
        fromAta,
        mint,
        payerTokenAccount,
        supplierKey.publicKey,
        toBaseUnits(amount, mintInfo.decimals),
        mintInfo.decimals,
      ),
      new TransactionInstruction({
        programId: MEMO_PROGRAM_ID,
        keys: [{ pubkey: supplierKey.publicKey, isSigner: true, isWritable: false }],
        data: Buffer.from(`refund:${txRef}`, "utf8"),
      }),
    );
    tx.sign(supplierKey);
    const attempt: RefundAttempt = { signature: bs58.encode(tx.signature!), blockhash, lastValidBlockHeight, state: "sent" };
    saveRefund(txRef, attempt);
    try {
      await solana().sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed", maxRetries: 5 });
    } catch (e) {
      // Rejected in preflight = never broadcast: forget the attempt so a retry can send a fresh one.
      // (A network error keeps the record: the transaction may still land, and a retry waits for it.)
      if (!/fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|timed? ?out|429|50[0-9]/i.test((e as Error).message)) {
        const all = readRefunds();
        delete all[txRef];
        writeFileSync(refundStorePath(), JSON.stringify(all, null, 2));
      }
      throw e;
    }
    if ((await waitForRefund(attempt)) !== "confirmed") return { ok: false, reason: "refund transaction expired; retry" };
    saveRefund(txRef, { ...attempt, state: "confirmed" });
    return { ok: true, refundTxRef: attempt.signature };
  } catch (e) {
    return { ok: false, reason: `Solana refund failed: ${(e as Error).message}` };
  }
}

export function verifyPayment(proof: PaymentProof, checkout: Checkout): Promise<VerifyResult> {
  if (proof.rail !== checkout.paymentRequirements.rail)
    return Promise.resolve({ ok: false, reason: "wrong payment rail for this checkout" });
  return proof.rail === "tbc" ? verifyTbc(proof, checkout) : verifySolana(proof, checkout);
}

export function refundPayment(proof: PaymentProof, amount: number, supplier: Supplier): Promise<RefundResult> {
  return proof.rail === "tbc" ? refundTbc(proof.txRef, amount) : refundSolana(proof.txRef, amount, supplier);
}
