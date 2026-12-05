// Solana Devnet USDC rail. OWNER: Claude A.
//
// The Guard pays a supplier in USDC on Solana DEVNET (test money only):
//   - SPL `transferChecked` from the Guard's token account to the supplier's associated token account
//     (created on the fly if missing, paid by the Guard)
//   - plus a Memo instruction carrying `req.reference` (the checkout id), so the supplier can match the payment
//
// Idempotency: before sending, the signed transaction's signature and its blockhash expiry are saved to
// data/solana-idempotency.json under the idempotency key. A retry with the same key never builds a new transfer
// while the previous one could still land: it waits for that signature instead. Only when the previous
// transaction provably expired without landing is a new one sent.
//
// Config (all optional, env):
//   SOLANA_RPC_URL        default https://api.devnet.solana.com
//   USDC_DEVNET_MINT      default 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU (Circle's Devnet USDC, 6 decimals)
//   GUARD_SOLANA_KEYPAIR  default keys/guard-devnet.json (Solana CLI JSON format; git-ignored)

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  TransactionExpiredBlockheightExceededError,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  getMint,
} from "@solana/spl-token";
import bs58 from "bs58";
import { config } from "../../../packages/shared/config.js";
import type { PaymentRail, PayRequest, PayResult } from "./types.js";
import { RailError } from "./types.js";

export const DEFAULT_RPC_URL = "https://api.devnet.solana.com";
export const DEFAULT_USDC_DEVNET_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
export const DEFAULT_GUARD_KEYPAIR = "keys/guard-devnet.json";
export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

/** Minimum SOL the Guard keeps for fees + creating a recipient token account (~0.002 SOL rent). */
const MIN_FEE_LAMPORTS = 3_000_000;

// Read env at call time, so scripts that load .env late still work.
export const solanaConfig = () => ({
  rpcUrl: process.env.SOLANA_RPC_URL || DEFAULT_RPC_URL,
  mint: process.env.USDC_DEVNET_MINT || DEFAULT_USDC_DEVNET_MINT,
  keypairPath: process.env.GUARD_SOLANA_KEYPAIR || DEFAULT_GUARD_KEYPAIR,
});

export const explorerTxUrl = (signature: string) => `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
export const explorerAddressUrl = (address: string) => `https://explorer.solana.com/address/${address}?cluster=devnet`;

let connection: Connection | undefined;
let connectionUrl: string | undefined;
export function getConnection(): Connection {
  const { rpcUrl } = solanaConfig();
  if (!connection || connectionUrl !== rpcUrl) {
    connection = new Connection(rpcUrl, "confirmed");
    connectionUrl = rpcUrl;
  }
  return connection;
}

export function loadKeypair(path: string): Keypair {
  if (!existsSync(path)) {
    throw new RailError(`Solana keypair not found at ${path}. Run \`npm run solana:setup\` first.`, false);
  }
  try {
    const secret = JSON.parse(readFileSync(path, "utf8")) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(secret));
  } catch (e) {
    throw new RailError(`invalid Solana keypair file ${path}: ${(e as Error).message}`, false);
  }
}

// ---------- idempotency store (idempotencyKey -> signature) ----------

type Attempt = {
  signature: string;
  /** The transaction cannot land after this block height. */
  lastValidBlockHeight: number;
  blockhash: string;
  state: "sent" | "confirmed" | "failed";
  reference: string;
  amount: number;
  payTo: string;
  updatedAt: string;
};

const storePath = () => join(config.dataDir, "solana-idempotency.json");

function readStore(): Record<string, Attempt> {
  const path = storePath();
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, Attempt>;
}

function saveAttempt(key: string, attempt: Attempt) {
  const path = storePath();
  mkdirSync(dirname(path), { recursive: true });
  const store = readStore();
  store[key] = { ...attempt, updatedAt: new Date().toISOString() };
  // write-then-rename so a crash never leaves a half-written file
  writeFileSync(`${path}.tmp`, JSON.stringify(store, null, 2));
  renameSync(`${path}.tmp`, path);
}

// ---------- helpers ----------

const isNetworkError = (e: unknown) =>
  /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|socket hang up|timed? ?out|429|Too Many Requests|50[0-9]/i.test(
    String((e as Error)?.message ?? e),
  );

function toBaseUnits(amount: number, decimals: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) throw new RailError(`invalid amount ${amount}`, false);
  // toFixed avoids float noise such as 0.1 + 0.2; the mint's decimals decide the precision
  const [whole, frac = ""] = amount.toFixed(decimals).split(".");
  return BigInt(whole + frac.padEnd(decimals, "0"));
}

function parsePublicKey(value: string, what: string): PublicKey {
  try {
    return new PublicKey(value);
  } catch {
    throw new RailError(`invalid ${what} Solana address: ${value}`, false);
  }
}

/** Waits for a signature until it confirms or its blockhash expires. */
async function confirm(conn: Connection, a: Attempt): Promise<"confirmed" | "expired"> {
  try {
    const res = await conn.confirmTransaction(
      { signature: a.signature, blockhash: a.blockhash, lastValidBlockHeight: a.lastValidBlockHeight },
      "confirmed",
    );
    if (res.value.err) {
      throw new RailError(`Solana transaction ${a.signature} failed on-chain: ${JSON.stringify(res.value.err)}`, false);
    }
    return "confirmed";
  } catch (e) {
    if (e instanceof RailError) throw e;
    if (e instanceof TransactionExpiredBlockheightExceededError) {
      // Expired per the RPC. Double-check it really never landed before allowing a resend.
      const status = (await conn.getSignatureStatus(a.signature, { searchTransactionHistory: true })).value;
      if (status && !status.err) return "confirmed";
      return "expired";
    }
    throw new RailError(`Solana RPC error while confirming ${a.signature}: ${(e as Error).message}`, true);
  }
}

// ---------- the rail ----------

async function pay(req: PayRequest): Promise<PayResult> {
  if (req.currency !== "USDC") throw new RailError(`Solana rail only supports USDC, got ${req.currency}`, false);
  const conn = getConnection();
  const cfg = solanaConfig();

  // 1. A previous attempt with this idempotency key? Never pay twice.
  const previous = readStore()[req.idempotencyKey];
  if (previous) {
    if (previous.state === "confirmed") return { txRef: previous.signature, explorerUrl: explorerTxUrl(previous.signature) };
    if (previous.state === "failed") {
      throw new RailError(`previous Solana attempt ${previous.signature} failed on-chain; not retrying`, false);
    }
    // "sent": it may still land. Wait for it instead of sending a second transfer.
    try {
      const outcome = await confirm(conn, previous);
      if (outcome === "confirmed") {
        saveAttempt(req.idempotencyKey, { ...previous, state: "confirmed" });
        return { txRef: previous.signature, explorerUrl: explorerTxUrl(previous.signature) };
      }
      // expired without landing: safe to build a new transaction below
    } catch (e) {
      if (e instanceof RailError && !e.retryable) saveAttempt(req.idempotencyKey, { ...previous, state: "failed" });
      throw e;
    }
  }

  // 2. Inputs and preflight checks (final errors: wrong address, no funds).
  const payer = loadKeypair(cfg.keypairPath);
  const mint = parsePublicKey(cfg.mint, "USDC mint");
  const recipient = parsePublicKey(req.payTo, "recipient");
  if (Buffer.byteLength(req.reference, "utf8") > 400) throw new RailError("memo reference too long", false);

  try {
    const mintInfo = await getMint(conn, mint, "confirmed", TOKEN_PROGRAM_ID);
    const units = toBaseUnits(req.amount, mintInfo.decimals);
    const fromAta = getAssociatedTokenAddressSync(mint, payer.publicKey);
    const toAta = getAssociatedTokenAddressSync(mint, recipient, true);

    const lamports = await conn.getBalance(payer.publicKey, "confirmed");
    if (lamports < MIN_FEE_LAMPORTS) {
      throw new RailError(`Guard wallet ${payer.publicKey.toBase58()} has too little SOL for fees (${lamports / 1e9} SOL)`, false);
    }
    const balance = await conn.getTokenAccountBalance(fromAta, "confirmed").catch(() => null);
    const available = BigInt(balance?.value.amount ?? "0");
    if (available < units) {
      throw new RailError(
        `insufficient USDC in Guard wallet: has ${Number(available) / 10 ** mintInfo.decimals}, needs ${req.amount}`,
        false,
      );
    }

    // 3. Build: create recipient token account if missing + transfer + memo(reference).
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: payer.publicKey, blockhash, lastValidBlockHeight }).add(
      createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, toAta, recipient, mint),
      createTransferCheckedInstruction(fromAta, mint, toAta, payer.publicKey, units, mintInfo.decimals),
      new TransactionInstruction({
        programId: MEMO_PROGRAM_ID,
        keys: [{ pubkey: payer.publicKey, isSigner: true, isWritable: false }],
        data: Buffer.from(req.reference, "utf8"),
      }),
    );
    tx.sign(payer);
    const signature = bs58.encode(tx.signature!);

    // 4. Record BEFORE sending: if we crash or time out now, a retry waits for this signature.
    const attempt: Attempt = {
      signature,
      blockhash,
      lastValidBlockHeight,
      state: "sent",
      reference: req.reference,
      amount: req.amount,
      payTo: req.payTo,
      updatedAt: new Date().toISOString(),
    };
    saveAttempt(req.idempotencyKey, attempt);

    try {
      await conn.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed", maxRetries: 5 });
    } catch (e) {
      const msg = (e as Error).message;
      if (isNetworkError(e)) throw new RailError(`Solana RPC unreachable while sending: ${msg}`, true); // record stays "sent"
      // Preflight simulation rejected it: it was never broadcast, so nothing can land.
      saveAttempt(req.idempotencyKey, { ...attempt, state: "failed" });
      throw new RailError(`Solana transaction rejected: ${msg}`, false);
    }

    let outcome: "confirmed" | "expired";
    try {
      outcome = await confirm(conn, attempt);
    } catch (e) {
      if (e instanceof RailError && !e.retryable) saveAttempt(req.idempotencyKey, { ...attempt, state: "failed" });
      throw e;
    }
    if (outcome === "expired") throw new RailError(`Solana transaction ${signature} expired before confirming`, true);
    saveAttempt(req.idempotencyKey, { ...attempt, state: "confirmed" });
    return { txRef: signature, explorerUrl: explorerTxUrl(signature) };
  } catch (e) {
    if (e instanceof RailError) throw e;
    if (isNetworkError(e)) throw new RailError(`Solana RPC error: ${(e as Error).message}`, true);
    throw new RailError(`Solana payment error: ${(e as Error).message}`, false);
  }
}

export const solanaRail: PaymentRail = {
  name: "solana",
  network: "solana-devnet",
  pay,
};
