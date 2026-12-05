// MOCK Georgian bank rail ("TBC-style"). THIS IS A MOCK, NOT THE TBC API.
// It exists so the demo runs without sandbox credentials. If TBC sandbox access is granted,
// a real adapter replaces services/guard/rails/tbc.ts and services/merchant/verify.ts. The rest stays the same.
//
// Features needed by the GAIA demo: idempotent payments, declines, timeouts, refunds, webhooks (callbacks).

import express from "express";
import { config } from "../../packages/shared/config.js";
import { newId, nowIso } from "../../packages/shared/http.js";

type BankPayment = {
  paymentId: string;
  idempotencyKey: string;
  payerAccount: string;
  payeeAccount: string;
  amount: number;
  currency: "GEL";
  reference: string;
  status: "succeeded" | "declined" | "refunded" | "partially_refunded";
  refundedAmount: number;
  declineReason?: string;
  createdAt: string;
};

const accounts = new Map<string, number>([
  [config.cafeBankAccount, 5000],
  ["GE00TB0000000000SUPP01", 0], // Tbilisi Coffee Roasters
  ["GE00TB0000000000SUPP02", 0], // Village Dairy
  ["GE00TB0000000000SUPP04", 0], // Kartuli Packaging
]);
const payments = new Map<string, BankPayment>();
const byIdempotencyKey = new Map<string, string>();
const webhooks = new Set<string>();
let failNext: null | "decline" | "timeout" | "timeout_after_commit" = null;

const app = express();
app.use(express.json());
app.use((_req, res, next) => {
  res.setHeader("x-mock-bank", "true");
  next();
});

async function notify(event: string, payment: BankPayment) {
  for (const url of webhooks) {
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event, payment }),
      signal: AbortSignal.timeout(3000),
    }).catch((e) => console.warn(`[bank-mock] webhook to ${url} failed: ${e.message}`));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Create a payment (debit payer, credit payee). Idempotent by `idempotencyKey`.
app.post("/v1/payments", async (req, res) => {
  const { payerAccount, payeeAccount, amount, currency, reference, idempotencyKey } = req.body ?? {};
  if (!payerAccount || !payeeAccount || !reference || !idempotencyKey || !(amount > 0) || currency !== "GEL") {
    return res.status(400).json({ error: "payerAccount, payeeAccount, amount>0, currency=GEL, reference, idempotencyKey required" });
  }
  const existing = byIdempotencyKey.get(idempotencyKey);
  if (existing) return res.json(payments.get(existing));

  const mode = failNext;
  failNext = null;
  if (mode === "timeout") {
    await sleep(8000); // longer than the caller's timeout; nothing is charged
    return res.status(504).json({ error: "gateway timeout (simulated)" });
  }

  const payment: BankPayment = {
    paymentId: newId("pay"),
    idempotencyKey,
    payerAccount,
    payeeAccount,
    amount: Math.round(amount * 100) / 100,
    currency: "GEL",
    reference,
    status: "succeeded",
    refundedAmount: 0,
    createdAt: nowIso(),
  };
  const balance = accounts.get(payerAccount) ?? 0;
  if (mode === "decline" || balance < payment.amount) {
    payment.status = "declined";
    payment.declineReason = mode === "decline" ? "card declined (simulated)" : "insufficient funds";
  } else {
    accounts.set(payerAccount, balance - payment.amount);
    accounts.set(payeeAccount, (accounts.get(payeeAccount) ?? 0) + payment.amount);
  }
  payments.set(payment.paymentId, payment);
  byIdempotencyKey.set(idempotencyKey, payment.paymentId);
  notify(payment.status === "succeeded" ? "payment.succeeded" : "payment.declined", payment);

  if (mode === "timeout_after_commit") {
    await sleep(8000); // charged, but the caller never hears back -> must retry with the same key
    return res.status(504).json({ error: "gateway timeout after commit (simulated)" });
  }
  res.status(payment.status === "succeeded" ? 201 : 402).json(payment);
});

app.get("/v1/payments/:id", (req, res) => {
  const p = payments.get(req.params.id);
  return p ? res.json(p) : res.status(404).json({ error: "not found" });
});

// Refund (full or partial) back to the payer.
app.post("/v1/payments/:id/refund", (req, res) => {
  const p = payments.get(req.params.id);
  if (!p) return res.status(404).json({ error: "not found" });
  if (p.status !== "succeeded" && p.status !== "partially_refunded")
    return res.status(409).json({ error: `cannot refund a ${p.status} payment` });
  const amount = Math.round(Number(req.body?.amount ?? p.amount - p.refundedAmount) * 100) / 100;
  if (!(amount > 0) || amount > p.amount - p.refundedAmount + 1e-9)
    return res.status(400).json({ error: "invalid refund amount" });
  const payeeBalance = accounts.get(p.payeeAccount) ?? 0;
  if (payeeBalance < amount) return res.status(409).json({ error: "payee has insufficient funds for refund" });
  accounts.set(p.payeeAccount, payeeBalance - amount);
  accounts.set(p.payerAccount, (accounts.get(p.payerAccount) ?? 0) + amount);
  p.refundedAmount += amount;
  p.status = p.refundedAmount >= p.amount - 1e-9 ? "refunded" : "partially_refunded";
  notify("payment.refunded", p);
  res.json(p);
});

app.post("/v1/webhooks", (req, res) => {
  if (typeof req.body?.url !== "string") return res.status(400).json({ error: "url required" });
  webhooks.add(req.body.url);
  res.json({ ok: true, webhooks: [...webhooks] });
});

// ---- demo controls ----
app.post("/admin/fail-next", (req, res) => {
  const mode = req.body?.mode;
  if (!["decline", "timeout", "timeout_after_commit", null].includes(mode))
    return res.status(400).json({ error: "mode must be decline | timeout | timeout_after_commit | null" });
  failNext = mode;
  res.json({ failNext });
});
app.get("/admin/accounts", (_req, res) => res.json(Object.fromEntries(accounts)));
app.get("/admin/payments", (_req, res) => res.json([...payments.values()]));

app.listen(config.bankPort, () => console.log(`[bank-mock] MOCK TBC-style bank on :${config.bankPort}`));
