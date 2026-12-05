// Georgian bank rail.
//  - TBC_CLIENT_ID + TBC_CLIENT_SECRET in .env → real TBC Bank API: "Business Integration Services – Transfers"
//    (sandbox by default, https://test-api.tbcbank.ge). The sandbox is MOCKED BY TBC: no real money moves and it only
//    accepts TBC's two test accounts, so the seller's (invented) account goes into the transfer text instead.
//  - otherwise (or TBC_RAIL=mock) → our MOCK bank (services/bank-mock), as before.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { config } from "../../../packages/shared/config.js";
import { BisClient, BisError, bisCredsFromEnv, SANDBOX_PAYEE, SANDBOX_PAYER } from "../../../packages/shared/tbc-bis.js";
import type { PaymentRail, PayRequest, PayResult } from "./types.js";
import { RailError } from "./types.js";

export const TBC_TX_PREFIX = "tbcbis:";

let client: BisClient | undefined;
export function tbcApiClient(): BisClient | undefined {
  if (process.env.TBC_RAIL === "mock") return undefined;
  const creds = bisCredsFromEnv("TBC");
  if (!creds) return undefined;
  if (!client || client.baseUrl !== creds.baseUrl?.replace(/\/+$/, "")) client = new BisClient(creds);
  return client;
}

// ---------- idempotency store: saved BEFORE the order is sent, so a crash/timeout can never pay twice ----------
type Attempt = { state: "sending" | "created"; transferId?: string; at: string };
const STORE = process.env.TBC_IDEMPOTENCY_FILE || join(config.dataDir, "tbc-transfers.json");
const loadStore = (): Record<string, Attempt> => (existsSync(STORE) ? JSON.parse(readFileSync(STORE, "utf8")) : {});
function saveAttempt(key: string, a: Attempt) {
  const all = loadStore();
  all[key] = a;
  mkdirSync(dirname(STORE), { recursive: true });
  writeFileSync(`${STORE}.tmp`, JSON.stringify(all, null, 2));
  renameSync(`${STORE}.tmp`, STORE);
}

async function payViaTbcApi(api: BisClient, req: PayRequest): Promise<PayResult> {
  const prev = loadStore()[req.idempotencyKey];
  if (!prev || prev.state === "sending") saveAttempt(req.idempotencyKey, { state: "sending", at: new Date().toISOString() });
  const sandbox = api.isSandbox;
  try {
    const st = await api.payOnce(
      {
        externalId: req.idempotencyKey,
        debitAccount: process.env.TBC_PAYER_ACCOUNT || (sandbox ? SANDBOX_PAYER : config.cafeBankAccount),
        creditAccount: sandbox ? process.env.TBC_SANDBOX_PAYEE || SANDBOX_PAYEE : req.payTo,
        amount: req.amount,
        currency: "GEL",
        description: `Ndoba ${req.reference}`,
        additionalDescription: sandbox ? `seller ${req.payTo} (sandbox test account used)` : `seller ${req.payTo}`,
      },
      {
        knownId: prev?.transferId,
        maybeSent: prev?.state === "sending",
        onCreated: (id) => saveAttempt(req.idempotencyKey, { state: "created", transferId: id, at: new Date().toISOString() }),
      },
    );
    if (st.state === "done") return { txRef: `${TBC_TX_PREFIX}${st.transferId}` };
    if (st.state === "failed") throw new RailError(`TBC transfer ${st.transferId} ${st.bankStatus}${st.reason ? `: ${st.reason}` : ""}`, false);
    // Still processing, or waiting to be signed in TBC Business Internet Bank: retrying only re-reads the status.
    throw new RailError(`TBC transfer ${st.transferId} is "${st.bankStatus}" (not finished yet)`, true);
  } catch (e) {
    if (e instanceof RailError) throw e;
    if (e instanceof BisError) throw new RailError(e.message, e.retryable);
    throw new RailError(`TBC API error: ${(e as Error).message}`, true);
  }
}

async function payViaMockBank(req: PayRequest): Promise<PayResult> {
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
}

export const tbcRail: PaymentRail = {
  name: "tbc",
  get network() {
    const api = tbcApiClient();
    return api ? (api.isSandbox ? "tbc-sandbox" : "tbc") : "tbc-mock";
  },
  async pay(req: PayRequest) {
    if (req.currency !== "GEL") throw new RailError("bank rail only supports GEL", false);
    const api = tbcApiClient();
    return api ? payViaTbcApi(api, req) : payViaMockBank(req);
  },
};
