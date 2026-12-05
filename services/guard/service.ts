// Guard service logic: owner state (mandate, inventory), payment proposals, approvals, execution.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { AuditLog } from "../../packages/shared/audit.js";
import { config } from "../../packages/shared/config.js";
import { HttpError, http, newId, nowIso } from "../../packages/shared/http.js";
import { loadOrCreateOwnerKey, signMandate } from "../../packages/shared/mandate.js";
import type {
  Checkout,
  InventoryItem,
  Mandate,
  Need,
  PaymentProposal,
  PaymentRecord,
  Product,
  SignedMandate,
  Supplier,
} from "../../packages/shared/types.js";
import { evaluate } from "./policy.js";
import { RailError, rails } from "./rails/index.js";

mkdirSync(config.dataDir, { recursive: true });
export const audit = new AuditLog(join(config.dataDir, "audit.jsonl"));
const owner = loadOrCreateOwnerKey(join(config.dataDir, "keys"));
const mandateFile = join(config.dataDir, "mandate.json");

let signedMandate: SignedMandate | null = existsSync(mandateFile) ? JSON.parse(readFileSync(mandateFile, "utf8")) : null;

// Demo café inventory (owner's trusted system). Values in base units.
const DEMO_INVENTORY: InventoryItem[] = [
  { category: "coffee", label: "Coffee beans", labelKa: "ყავის მარცვალი", unit: "kg", current: 2, reorderPoint: 3, par: 8 },
  { category: "milk", label: "Milk", labelKa: "რძე", unit: "l", current: 10, reorderPoint: 15, par: 40 },
  { category: "cups", label: "Paper cups", labelKa: "ქაღალდის ჭიქები", unit: "pcs", current: 350, reorderPoint: 200, par: 600 },
];
export const inventory: InventoryItem[] = DEMO_INVENTORY.map((i) => ({ ...i }));

const payments = new Map<string, PaymentRecord>();
const blockedAt: number[] = [];
let circuitOpen = false;
let circuitReason = "";

export class GuardError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

// ---------------- Mandate ----------------

export function getMandate() {
  return signedMandate;
}

export function setMandate(input: Omit<Mandate, "id">): SignedMandate {
  const mandate: Mandate = { ...input, id: newId("mdt") };
  signedMandate = signMandate(mandate, owner.privateKey, owner.publicKeyPem);
  writeFileSync(mandateFile, JSON.stringify(signedMandate, null, 2));
  audit.append("owner", "mandate.signed", { mandateId: mandate.id, mandate });
  return signedMandate;
}

/** Creates the demo mandate on first start (allowed suppliers and their payees read once from the supplier platform). */
export async function ensureDefaultMandate() {
  if (signedMandate) return;
  const suppliers = await http<Supplier[]>(`${config.merchantUrl}/api/suppliers`);
  const pick = ["sup_tbilisi_roasters", "sup_village_dairy", "sup_milano_import"];
  setMandate({
    owner: "Café Rustaveli (demo)",
    agentId: "cafe-agent-1",
    allowedCategories: ["coffee", "milk", "cups"],
    allowedSuppliers: suppliers.filter((s) => pick.includes(s.id)).map((s) => ({ supplierId: s.id, payTo: s.payTo })),
    approvalAboveGEL: 250,
    maxPerOrderGEL: 500,
    weeklyBudgetGEL: 600,
    validFrom: new Date(Date.now() - 60_000).toISOString(),
    validUntil: new Date(Date.now() + 30 * 24 * 3600_000).toISOString(),
  });
}

// ---------------- Inventory / needs ----------------

// What each payment buys, in base units (kept here so the contract type stays unchanged).
const paymentItems = new Map<string, { category: string; quantity: number }[]>();
// When the owner last counted each category; payments after that are "on order" (not yet in the count).
const countedAt = new Map<string, number>();

/** Quantity already bought or awaiting the owner since the last count, so the agent can't buy the same need twice. */
export function onOrder(category: string, excludePaymentId?: string): number {
  const since = countedAt.get(category) ?? 0;
  let total = 0;
  for (const p of payments.values()) {
    if (p.id === excludePaymentId || !["processing", "succeeded", "pending_approval"].includes(p.status)) continue;
    if (Date.parse(p.createdAt) < since) continue;
    for (const it of paymentItems.get(p.id) ?? []) if (it.category === category) total += it.quantity;
  }
  return total;
}

export function getNeeds(excludePaymentId?: string): Need[] {
  return inventory.map((i) => {
    const incoming = onOrder(i.category, excludePaymentId);
    return {
      category: i.category,
      unit: i.unit,
      quantity: i.current <= i.reorderPoint ? Math.max(0, i.par - i.current - incoming) : 0,
    };
  });
}

export function setInventory(category: string, current: number) {
  const item = inventory.find((i) => i.category === category);
  if (!item) throw new GuardError(404, `unknown category ${category}`);
  item.current = current;
  countedAt.set(category, Date.now());
  audit.append("owner", "inventory.updated", { category, current });
  return item;
}

// ---------------- Payments ----------------

function spentLast7DaysGEL(): number {
  const since = Date.now() - 7 * 24 * 3600_000;
  return [...payments.values()]
    .filter((p) => p.status === "succeeded" && Date.parse(p.updatedAt) >= since)
    .reduce((s, p) => s + p.decision.amountGEL, 0);
}

function tripCircuitIfNeeded() {
  const now = Date.now();
  while (blockedAt.length && blockedAt[0] < now - 10 * 60_000) blockedAt.shift();
  const paidLastHour = [...payments.values()].filter(
    (p) => p.status === "succeeded" && Date.parse(p.updatedAt) > now - 3600_000,
  ).length;
  const reason = blockedAt.length >= 3 ? "3+ blocked attempts in 10 minutes" : paidLastHour >= 6 ? "6+ payments in 1 hour" : "";
  if (reason && !circuitOpen) {
    circuitOpen = true;
    circuitReason = reason;
    audit.append("guard", "circuit.opened", { reason });
  }
}

export function getCircuit() {
  return { open: circuitOpen, reason: circuitReason };
}

export function resetCircuit() {
  circuitOpen = false;
  circuitReason = "";
  blockedAt.length = 0;
  audit.append("owner", "circuit.reset", {});
}

/** DEMO ONLY: back to the starting state (inventory, payments, circuit). The audit log is kept: it is append-only. */
export function resetDemo() {
  inventory.splice(0, inventory.length, ...DEMO_INVENTORY.map((i) => ({ ...i })));
  payments.clear();
  paymentItems.clear();
  orderIds.clear();
  countedAt.clear();
  circuitOpen = false;
  circuitReason = "";
  blockedAt.length = 0;
  audit.append("owner", "demo.reset", {});
}

async function loadContext(proposal: PaymentProposal) {
  let checkout: Checkout | null = null;
  try {
    checkout = await http<Checkout>(`${config.merchantUrl}/api/checkouts/${encodeURIComponent(proposal.checkoutId)}`);
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 404)) throw new GuardError(502, `supplier platform unreachable: ${(e as Error).message}`);
  }
  const suppliers = await http<Supplier[]>(`${config.merchantUrl}/api/suppliers`);
  const supplier = suppliers.find((s) => s.id === (checkout?.supplierId ?? proposal.supplierId)) ?? null;
  let productTexts: { productId: string; text: string }[] = [];
  if (checkout) {
    const products = await http<Product[]>(`${config.merchantUrl}/api/products?supplierId=${checkout.supplierId}`);
    productTexts = checkout.lineItems.map((li) => ({
      productId: li.productId,
      text: `${products.find((p) => p.id === li.productId)?.description ?? ""} ${li.name}`,
    }));
  }
  return { checkout, supplier, productTexts };
}

async function decide(proposal: PaymentProposal, excludePaymentId?: string) {
  const { checkout, supplier, productTexts } = await loadContext(proposal);
  const alreadyPaid = [...payments.values()].some(
    (p) =>
      p.id !== excludePaymentId &&
      p.proposal.checkoutId === proposal.checkoutId &&
      ["succeeded", "processing"].includes(p.status),
  );
  const decision = evaluate({
    signed: signedMandate,
    trustedOwnerKey: owner.publicKeyPem,
    proposal,
    checkout,
    supplier,
    productTexts,
    needs: getNeeds(excludePaymentId),
    spentLast7DaysGEL: spentLast7DaysGEL(),
    circuitOpen,
    alreadyPaid,
    usdcToGel: config.usdcToGel,
    now: new Date(),
  });
  return { decision, checkout };
}

/** Called by the agent. The agent can only PROPOSE; the Guard decides and pays. */
export async function proposePayment(proposal: PaymentProposal): Promise<PaymentRecord> {
  audit.append("agent", "payment.proposed", { ...proposal });
  const { decision, checkout } = await decide(proposal);
  const record: PaymentRecord = {
    id: newId("gpay"),
    proposal,
    decision,
    status: decision.outcome === "approved" ? "processing" : decision.outcome === "needs_approval" ? "pending_approval" : "blocked",
    rail: checkout?.paymentRequirements.rail ?? "tbc",
    amount: checkout?.total ?? proposal.claimedAmount,
    currency: checkout?.currency ?? proposal.claimedCurrency,
    payTo: checkout?.paymentRequirements.payTo ?? "",
    attempts: 0,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  payments.set(record.id, record);
  paymentItems.set(record.id, (checkout?.lineItems ?? []).map((li) => ({ category: li.category, quantity: li.quantity * li.packSize })));
  audit.append("guard", `decision.${decision.outcome}`, {
    paymentId: record.id,
    checkoutId: proposal.checkoutId,
    amountGEL: decision.amountGEL,
    failedRules: decision.hits.filter((h) => h.outcome !== "approved"),
  });
  if (decision.outcome === "blocked") {
    blockedAt.push(Date.now());
    tripCircuitIfNeeded();
  }
  if (record.status === "processing") await execute(record);
  return record;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Pays through the rail with retries. The idempotency key (= payment id) makes retries safe. */
// Orders created at the supplier for our payments (kept here so the contract type stays unchanged).
const orderIds = new Map<string, string>();

/** After paying, the Guard hands the proof to the supplier itself (like an x402 facilitator settling), so an order
 *  exists even if the agent already stopped, e.g. the owner approved after the agent's wait ended. The supplier still
 *  verifies the payment with the rail, and delivering the same proof twice returns the same order. Best effort. */
async function deliverProof(record: PaymentRecord) {
  try {
    const order = await http<{ id: string; status: string }>(
      `${config.merchantUrl}/api/checkouts/${encodeURIComponent(record.proposal.checkoutId)}/complete`,
      { body: { payment: { rail: record.rail, reference: record.proposal.checkoutId, txRef: record.txRef } }, timeoutMs: 30_000 },
    );
    orderIds.set(record.id, order.id);
    audit.append("guard", "order.confirmed_by_supplier", { paymentId: record.id, orderId: order.id, status: order.status });
  } catch (e) {
    audit.append("guard", "order.delivery_failed", { paymentId: record.id, error: (e as Error).message });
  }
}

async function execute(record: PaymentRecord) {
  const rail = rails[record.rail];
  record.status = "processing";
  for (let attempt = 1; attempt <= 3; attempt++) {
    record.attempts = attempt;
    record.updatedAt = nowIso();
    try {
      audit.append("guard", "payment.attempt", { paymentId: record.id, rail: record.rail, attempt });
      const result = await rail.pay({
        amount: record.amount,
        currency: record.currency,
        payTo: record.payTo,
        reference: record.proposal.checkoutId,
        idempotencyKey: record.id,
      });
      record.status = "succeeded";
      record.txRef = result.txRef;
      record.explorerUrl = result.explorerUrl;
      record.error = undefined;
      record.updatedAt = nowIso();
      audit.append(`rail:${record.rail}`, "payment.succeeded", {
        paymentId: record.id,
        txRef: result.txRef,
        explorerUrl: result.explorerUrl,
        amount: record.amount,
        currency: record.currency,
      });
      tripCircuitIfNeeded();
      await deliverProof(record);
      return;
    } catch (e) {
      const retryable = e instanceof RailError ? e.retryable : true;
      record.error = (e as Error).message;
      audit.append(`rail:${record.rail}`, "payment.attempt_failed", { paymentId: record.id, attempt, retryable, error: record.error });
      if (!retryable) break;
      if (attempt < 3) await sleep(500 * 2 ** (attempt - 1));
    }
  }
  record.status = "failed";
  record.updatedAt = nowIso();
  audit.append("guard", "payment.failed", { paymentId: record.id, error: record.error });
}

/** Owner approves or rejects a pending payment. On approve the Guard re-checks everything first. */
export async function resolveApproval(paymentId: string, approve: boolean, note = ""): Promise<PaymentRecord> {
  const record = payments.get(paymentId);
  if (!record) throw new GuardError(404, "unknown payment");
  if (record.status !== "pending_approval") throw new GuardError(409, `payment is ${record.status}`);
  audit.append("owner", approve ? "approval.granted" : "approval.rejected", { paymentId, note });
  if (!approve) {
    record.status = "rejected";
    record.updatedAt = nowIso();
    return record;
  }
  // Re-evaluate: the owner can approve "needs_approval" rules, never "blocked" ones.
  const { decision } = await decide(record.proposal, record.id);
  record.decision = decision;
  if (decision.outcome === "blocked") {
    record.status = "blocked";
    record.updatedAt = nowIso();
    audit.append("guard", "decision.blocked_after_approval", {
      paymentId,
      failedRules: decision.hits.filter((h) => h.outcome === "blocked"),
    });
    return record;
  }
  await execute(record);
  return record;
}

export function getPayment(id: string): PaymentRecord {
  const p = payments.get(id);
  if (!p) throw new GuardError(404, "unknown payment");
  return p;
}

export const listPayments = () => [...payments.values()].reverse();

/** What the agent gets back: status, reasons, and (if paid) the proof to hand to the supplier. */
export function agentView(p: PaymentRecord) {
  return {
    paymentId: p.id,
    status: p.status,
    amount: p.amount,
    currency: p.currency,
    rail: p.rail,
    failedRules: p.decision.hits.filter((h) => h.outcome !== "approved").map((h) => ({ rule: h.rule, outcome: h.outcome, message: h.message })),
    paymentProof: p.status === "succeeded" ? { rail: p.rail, reference: p.proposal.checkoutId, txRef: p.txRef } : undefined,
    orderId: orderIds.get(p.id),
    explorerUrl: p.explorerUrl,
    error: p.status === "failed" ? p.error : undefined,
    next:
      p.status === "succeeded"
        ? orderIds.has(p.id)
          ? "Paid, and the Guard already delivered the proof: the supplier created the order (orderId). Calling complete_checkout again is safe and returns the same order."
          : "Call complete_checkout on the supplier with paymentProof."
        : p.status === "pending_approval"
          ? "Waiting for the owner. Poll get_payment_status; do not create a new payment."
          : p.status === "blocked"
            ? "Do not retry this purchase. Explain the blocked rules to the owner."
            : p.status === "failed"
              ? "Payment failed after retries. Tell the owner; you may propose again later."
              : undefined,
  };
}

export function ownerSummary() {
  return {
    mandate: signedMandate,
    needs: getNeeds(),
    inventory: inventory.map((i) => ({ ...i, onOrder: onOrder(i.category) })),
    circuit: getCircuit(),
    spentLast7DaysGEL: Math.round(spentLast7DaysGEL() * 100) / 100,
    payments: listPayments().map((p) => ({ ...p, orderId: orderIds.get(p.id) })),
  };
}
