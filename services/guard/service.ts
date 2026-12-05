// Guard service logic: owner state (mandate, purchase rules), payment proposals, approvals, execution.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { AuditLog } from "../../packages/shared/audit.js";
import { config } from "../../packages/shared/config.js";
import { HttpError, http, newId, nowIso } from "../../packages/shared/http.js";
import { loadOrCreateOwnerKey, signMandate } from "../../packages/shared/mandate.js";
import type {
  BaseUnit,
  Category,
  Checkout,
  Mandate,
  Need,
  PurchaseRule,
  PurchaseRuleInput,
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

const rulesFile = join(config.dataDir, "rules.json");
const UNIT: Record<Category, BaseUnit> = { coffee: "kg", milk: "l", cups: "pcs" };
const DAY = 24 * 3600_000;

/** Demo purchase rules: what the owner delegates to the agent. Milk and coffee are due now; cups were bought 10 days ago. */
function demoRules(): PurchaseRule[] {
  const now = Date.now();
  const iso = (t: number) => new Date(t).toISOString();
  return [
    { id: "rule_milk", title: "რძე ყოველ კვირას", category: "milk", unit: "l", quantity: 30, everyDays: 7, maxUnitPriceGEL: 5,
      supplierIds: ["sup_village_dairy"], active: true, nextDueAt: iso(now - 60_000) },
    { id: "rule_coffee", title: "ყავის მარცვალი ორ კვირაში ერთხელ", category: "coffee", unit: "kg", quantity: 6, everyDays: 14,
      maxUnitPriceGEL: 60, supplierIds: [], active: true, nextDueAt: iso(now - 60_000) },
    { id: "rule_cups", title: "ჭიქები თვეში ერთხელ", category: "cups", unit: "pcs", quantity: 500, everyDays: 30, maxUnitPriceGEL: 0.2,
      supplierIds: [], active: true, lastPurchasedAt: iso(now - 10 * DAY), nextDueAt: iso(now + 20 * DAY) },
  ];
}
export const rules: PurchaseRule[] = existsSync(rulesFile) ? JSON.parse(readFileSync(rulesFile, "utf8")) : demoRules();
const saveRules = () => writeFileSync(rulesFile, JSON.stringify(rules, null, 2));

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
  // Mandates signed by the earlier café-only default are replaced by the general one (agent id changed).
  if (signedMandate && signedMandate.mandate.agentId !== "cafe-agent-1") return;
  const suppliers = await http<Supplier[]>(`${config.merchantUrl}/api/suppliers`);
  const pick = ["sup_tbilisi_roasters", "sup_village_dairy", "sup_milano_import"];
  setMandate({
    owner: "Demo owner",
    agentId: "ndoba-agent-1",
    allowedCategories: ["coffee", "milk", "cups"],
    allowedSuppliers: suppliers.filter((s) => pick.includes(s.id)).map((s) => ({ supplierId: s.id, payTo: s.payTo })),
    approvalAboveGEL: 250,
    maxPerOrderGEL: 500,
    weeklyBudgetGEL: 600,
    validFrom: new Date(Date.now() - 60_000).toISOString(),
    validUntil: new Date(Date.now() + 30 * 24 * 3600_000).toISOString(),
  });
}

// ---------------- Purchase rules / what is due ----------------

// What each payment buys, in base units (kept here so the contract type stays unchanged).
const paymentItems = new Map<string, { category: string; quantity: number }[]>();

/** Quantity of a category in payments since `since` with the given statuses. */
function boughtSince(category: string, since: number, statuses: string[], excludePaymentId?: string): number {
  let total = 0;
  for (const p of payments.values()) {
    if (p.id === excludePaymentId || !statuses.includes(p.status) || Date.parse(p.createdAt) < since) continue;
    for (const it of paymentItems.get(p.id) ?? []) if (it.category === category) total += it.quantity;
  }
  return total;
}

const OPEN = ["processing", "succeeded", "pending_approval"];
const isDue = (r: PurchaseRule, now = Date.now()) => r.active && Date.parse(r.nextDueAt) <= now;

/** Already bought or waiting for the owner in the current cycle of the rule, so the agent can't buy the same thing twice. */
export function onOrder(rule: PurchaseRule, excludePaymentId?: string): number {
  return boughtSince(rule.category, Date.parse(rule.nextDueAt), OPEN, excludePaymentId);
}

/** What is due now, per category: from the owner's rules, never from the agent. */
export function getNeeds(excludePaymentId?: string): Need[] {
  return rules.map((r) => ({
    category: r.category,
    unit: r.unit,
    quantity: isDue(r) ? Math.max(0, r.quantity - onOrder(r, excludePaymentId)) : 0,
    ruleId: r.id,
    maxUnitPriceGEL: r.maxUnitPriceGEL,
    supplierIds: r.supplierIds,
  }));
}

/** The agent's view: due rules with the remaining quantity, plus when the others come due. */
export function getDuePurchases() {
  const now = Date.now();
  const needs = getNeeds();
  return {
    due: rules
      .filter((r) => isDue(r, now))
      .map((r) => ({
        ruleId: r.id,
        title: r.title,
        category: r.category,
        quantityToBuy: needs.find((n) => n.ruleId === r.id)?.quantity ?? 0,
        unit: r.unit,
        maxUnitPriceGEL: r.maxUnitPriceGEL ?? null,
        preferredSuppliers: r.supplierIds,
        alreadyOrderedThisCycle: onOrder(r),
      })),
    notDue: rules
      .filter((r) => !isDue(r, now))
      .map((r) => ({ ruleId: r.id, title: r.title, nextDueAt: r.active ? r.nextDueAt : null, active: r.active })),
  };
}

export function ruleView(r: PurchaseRule) {
  return { ...r, due: isDue(r), onOrder: onOrder(r), remaining: getNeeds().find((n) => n.ruleId === r.id)?.quantity ?? 0 };
}

export function createRule(input: PurchaseRuleInput): PurchaseRule {
  if (rules.some((r) => r.category === input.category)) throw new GuardError(409, `a rule for ${input.category} already exists; edit it`);
  const rule: PurchaseRule = { ...input, id: newId("rule"), unit: UNIT[input.category], nextDueAt: nowIso() };
  rules.push(rule);
  saveRules();
  audit.append("owner", "rule.created", { rule });
  return rule;
}

export function updateRule(id: string, input: PurchaseRuleInput): PurchaseRule {
  const rule = rules.find((r) => r.id === id);
  if (!rule) throw new GuardError(404, "unknown rule");
  if (input.category !== rule.category && rules.some((r) => r.category === input.category))
    throw new GuardError(409, `a rule for ${input.category} already exists`);
  const lastOrPast = rule.lastPurchasedAt ? Date.parse(rule.lastPurchasedAt) : Date.parse(rule.nextDueAt) - rule.everyDays * DAY;
  Object.assign(rule, input, { unit: UNIT[input.category] });
  // A new frequency counts from the last purchase.
  if (rule.lastPurchasedAt) rule.nextDueAt = new Date(lastOrPast + rule.everyDays * DAY).toISOString();
  saveRules();
  audit.append("owner", "rule.updated", { rule });
  return rule;
}

export function deleteRule(id: string) {
  const i = rules.findIndex((r) => r.id === id);
  if (i < 0) throw new GuardError(404, "unknown rule");
  const [rule] = rules.splice(i, 1);
  saveRules();
  audit.append("owner", "rule.deleted", { ruleId: id, title: rule.title });
  return { ok: true };
}

/** "Buy now": the owner brings a rule's next purchase forward to now. */
export function makeDueNow(id: string): PurchaseRule {
  const rule = rules.find((r) => r.id === id);
  if (!rule) throw new GuardError(404, "unknown rule");
  rule.nextDueAt = nowIso();
  rule.active = true;
  saveRules();
  audit.append("owner", "rule.due_now", { ruleId: id, title: rule.title });
  return rule;
}

/** After a successful payment: a rule whose quantity is now fully bought starts its next cycle in `everyDays`. */
function advanceRules(record: PaymentRecord) {
  for (const it of paymentItems.get(record.id) ?? []) {
    const rule = rules.find((r) => r.category === it.category && isDue(r));
    if (!rule) continue;
    if (boughtSince(rule.category, Date.parse(rule.nextDueAt), ["succeeded"]) < rule.quantity) continue;
    rule.lastPurchasedAt = nowIso();
    rule.nextDueAt = new Date(Date.now() + rule.everyDays * DAY).toISOString();
    saveRules();
    audit.append("guard", "rule.fulfilled", { ruleId: rule.id, paymentId: record.id, nextDueAt: rule.nextDueAt });
  }
}

let autopilot = false;
export const getAutopilot = () => autopilot;
export function setAutopilot(on: boolean) {
  autopilot = on;
  audit.append("owner", on ? "autopilot.on" : "autopilot.off", {});
  return { autopilot };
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

/** DEMO ONLY: back to the starting state (rules, payments, circuit). The audit log is kept: it is append-only. */
export function resetDemo() {
  rules.splice(0, rules.length, ...demoRules());
  saveRules();
  autopilot = false;
  payments.clear();
  paymentItems.clear();
  orderIds.clear();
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
      advanceRules(record);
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
    rules: rules.map(ruleView),
    autopilot,
    circuit: getCircuit(),
    spentLast7DaysGEL: Math.round(spentLast7DaysGEL() * 100) / 100,
    payments: listPayments().map((p) => ({ ...p, orderId: orderIds.get(p.id) })),
  };
}
