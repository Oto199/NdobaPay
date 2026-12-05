// Guard service logic: owner state (mandate, purchase rules), payment proposals, approvals, execution.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { AuditLog } from "../../packages/shared/audit.js";
import { config } from "../../packages/shared/config.js";
import { HttpError, http, newId, nowIso } from "../../packages/shared/http.js";
import { loadOrCreateOwnerKey, signMandate } from "../../packages/shared/mandate.js";
import type {
  Checkout,
  Mandate,
  PurchaseRule,
  PurchaseRuleInput,
  RuleCheck,
  PaymentProposal,
  PaymentRecord,
  Product,
  SignedMandate,
  Supplier,
} from "../../packages/shared/types.js";
import { Category } from "../../packages/shared/types.js";
import { evaluate } from "./policy.js";
import { RailError, rails } from "./rails/index.js";

mkdirSync(config.dataDir, { recursive: true });
export const audit = new AuditLog(join(config.dataDir, "audit.jsonl"));
const owner = loadOrCreateOwnerKey(join(config.dataDir, "keys"));
const mandateFile = join(config.dataDir, "mandate.json");

let signedMandate: SignedMandate | null = existsSync(mandateFile) ? JSON.parse(readFileSync(mandateFile, "utf8")) : null;

const rulesFile = join(config.dataDir, "rules.json");
const DAY = 24 * 3600_000;

/** Demo rules. Milk: pinned by link (exact product). Coffee: described in words ("find"), so its first purchase
 *  needs the owner's OK. Cups: bought 10 days ago, due in 20 days. */
function demoRules(): PurchaseRule[] {
  const now = Date.now();
  const iso = (t: number) => new Date(t).toISOString();
  return [
    { id: "rule_milk", title: "რძე 3.2%, 30 ბოთლი ყოველ კვირას", mode: "exact", query: `${config.merchantUrl}/p/p_milk_1l`,
      productId: "p_milk_1l", supplierId: "sup_village_dairy", category: "milk", quantity: 30, everyDays: 7,
      maxPricePerItemGEL: 5, supplierIds: [], active: true, nextDueAt: iso(now - 60_000) },
    { id: "rule_coffee", title: "ესპრესოს მარცვალი, 6 კგ ორ კვირაში ერთხელ", mode: "find", query: "espresso coffee beans 1 kg",
      category: "coffee", quantity: 6, everyDays: 14, maxPricePerItemGEL: 60, supplierIds: [], active: true, nextDueAt: iso(now - 60_000) },
    { id: "rule_cups", title: "ქაღალდის ჭიქები, თვეში ერთხელ", mode: "find", query: "paper cups 250 ml, pack of 100",
      category: "cups", quantity: 5, everyDays: 30, maxPricePerItemGEL: 20, supplierIds: [], active: true,
      lastPurchasedAt: iso(now - 10 * DAY), nextDueAt: iso(now + 20 * DAY) },
  ];
}
function loadRules(): PurchaseRule[] {
  if (!existsSync(rulesFile)) return demoRules();
  const saved = JSON.parse(readFileSync(rulesFile, "utf8")) as PurchaseRule[];
  return saved.every((r) => r.mode && r.query) ? saved : demoRules(); // older rule format: start from the demo rules
}
export const rules: PurchaseRule[] = loadRules();
const saveRules = () => writeFileSync(rulesFile, JSON.stringify(rules, null, 2));

const payments = new Map<string, PaymentRecord>();
const checkouts = new Map<string, Checkout | null>(); // the checkout each payment was decided on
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
  // Earlier default mandates (café-only, or fewer categories/sellers than now) are replaced by the current default.
  const m = signedMandate?.mandate;
  const suppliers = await http<Supplier[]>(`${config.merchantUrl}/api/suppliers`);
  const pick = suppliers.map((s) => s.id).filter((id) => id !== "sup_kartuli_pack"); // Kartuli stays "new seller" (owner asked)
  const isOldDefault = m && (m.agentId === "cafe-agent-1" || (m.owner === "Demo owner" &&
    (m.allowedCategories.length < Category.options.length || pick.some((id) => !m.allowedSuppliers.some((a) => a.supplierId === id)))));
  if (m && !isOldDefault) return;
  setMandate({
    owner: "Demo owner",
    agentId: "ndoba-agent-1",
    allowedCategories: [...Category.options],
    allowedSuppliers: suppliers.filter((s) => pick.includes(s.id)).map((s) => ({ supplierId: s.id, payTo: s.payTo })),
    approvalAboveGEL: 250,
    maxPerOrderGEL: 500,
    weeklyBudgetGEL: 600,
    validFrom: new Date(Date.now() - 60_000).toISOString(),
    validUntil: new Date(Date.now() + 30 * 24 * 3600_000).toISOString(),
  });
}

// ---------------- Purchase rules / what is due ----------------

// What each payment buys (kept here so the contract type stays unchanged).
const paymentItems = new Map<string, { productId: string; quantity: number }[]>();

const OPEN = ["processing", "succeeded", "pending_approval"];
const isDue = (r: PurchaseRule, now = Date.now()) => r.active && !r.done && Date.parse(r.nextDueAt) <= now;

/** Items bought (or waiting for the owner) for a rule in its current cycle, so the agent can't buy the same thing twice. */
function itemsForRule(rule: PurchaseRule, statuses = OPEN, excludePaymentId?: string): number {
  const since = Date.parse(rule.nextDueAt);
  let total = 0;
  for (const p of payments.values()) {
    if (p.id === excludePaymentId || p.proposal.ruleId !== rule.id || !statuses.includes(p.status) || Date.parse(p.createdAt) < since) continue;
    for (const it of paymentItems.get(p.id) ?? []) total += it.quantity;
  }
  return total;
}

const remaining = (r: PurchaseRule, excludePaymentId?: string) => (isDue(r) ? Math.max(0, r.quantity - itemsForRule(r, OPEN, excludePaymentId)) : 0);

/** The trusted view of a rule the Guard checks a payment against. */
function ruleCheck(ruleId: string | undefined, excludePaymentId?: string): RuleCheck | null {
  const r = rules.find((x) => x.id === ruleId);
  if (!r) return null;
  return {
    id: r.id, mode: r.mode, productId: r.productId, supplierId: r.supplierId, due: isDue(r), remaining: remaining(r, excludePaymentId),
    maxPricePerItemGEL: r.maxPricePerItemGEL, supplierIds: r.supplierIds, nextDueAt: r.nextDueAt,
  };
}

/** The agent's view: due rules with what is left to buy, plus when the others come due. */
export function getDuePurchases() {
  const now = Date.now();
  return {
    due: rules
      .filter((r) => isDue(r, now))
      .map((r) => ({
        ruleId: r.id,
        title: r.title,
        mode: r.mode,
        whatOwnerWrote: r.query,
        ...(r.mode === "exact" ? { productId: r.productId, supplierId: r.supplierId } : { category: r.category ?? null }),
        itemsToBuy: remaining(r),
        maxPricePerItemGEL: r.maxPricePerItemGEL ?? null,
        preferredSuppliers: r.supplierIds,
        oneTime: r.everyDays === null,
        note: r.mode === "find" ? "Search for it (search_products); the owner confirms the first purchase." : "Buy exactly this product at this seller.",
      })),
    notDue: rules
      .filter((r) => !isDue(r, now))
      .map((r) => ({ ruleId: r.id, title: r.title, nextDueAt: r.active && !r.done ? r.nextDueAt : null, done: !!r.done, active: r.active })),
  };
}

export function ruleView(r: PurchaseRule) {
  return { ...r, due: isDue(r), onOrder: isDue(r) ? itemsForRule(r) : 0, remaining: remaining(r) };
}

type ProductLite = { id: string; supplierId: string; category: PurchaseRule["category"]; name: string; nameKa: string; price: number; currency: string; url?: string };

/** Hosts our product links can carry: the seller platform's public URL and its internal URL (same rule as the seller's get_product). */
function sellerHosts(): Set<string> {
  const hosts = new Set<string>();
  for (const u of [process.env.MERCHANT_PUBLIC_URL, config.merchantUrl]) {
    if (!u) continue;
    try {
      const h = new URL(u);
      hosts.add(h.host);
      if (h.hostname === "localhost") hosts.add(`127.0.0.1${h.port ? `:${h.port}` : ""}`);
      if (h.hostname === "127.0.0.1") hosts.add(`localhost${h.port ? `:${h.port}` : ""}`);
    } catch {}
  }
  return hosts;
}

/** A link to a product page on the Ndoba seller platform → that product. Any other host: not a connected seller. */
export async function resolveLink(link: string): Promise<ProductLite> {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    throw new GuardError(400, "not a link");
  }
  const notNdoba = `${url.host} is not a seller connected to Ndoba, so the agent can't pay there. Describe the product in words instead and the agent will search.`;
  const id = url.pathname.match(/^\/p\/([\w-]+)\/?$/)?.[1];
  if (!id || !sellerHosts().has(url.host)) throw new GuardError(404, notNdoba);
  const products = await http<ProductLite[]>(`${config.merchantUrl}/api/products`);
  const product = products.find((p) => p.id === id);
  if (!product) throw new GuardError(404, notNdoba);
  return product;
}

/** The owner's input: a product link (pins one exact product) or words (the agent searches). */
export async function createRule(input: PurchaseRuleInput): Promise<PurchaseRule> {
  let rule: PurchaseRule = { ...input, id: newId("rule"), nextDueAt: nowIso() };
  if (/^https?:\/\//i.test(input.query.trim())) {
    const p = await resolveLink(input.query);
    rule = { ...rule, mode: "exact", productId: p.id, supplierId: p.supplierId, category: p.category, title: input.title === input.query ? p.nameKa : input.title };
  } else rule = { ...rule, mode: "find", productId: undefined, supplierId: undefined };
  rules.push(rule);
  saveRules();
  audit.append("owner", "rule.created", { rule });
  return rule;
}

/** Edits how many, how often, max price, sellers, name, active. What the rule buys stays (make a new rule to change it). */
export function updateRule(id: string, input: Partial<PurchaseRuleInput>): PurchaseRule {
  const rule = rules.find((r) => r.id === id);
  if (!rule) throw new GuardError(404, "unknown rule");
  const { title, quantity, everyDays, maxPricePerItemGEL, supplierIds, active } = input;
  Object.assign(rule, { title: title ?? rule.title, quantity: quantity ?? rule.quantity, maxPricePerItemGEL, supplierIds: supplierIds ?? rule.supplierIds, active: active ?? rule.active });
  if (everyDays !== undefined && everyDays !== rule.everyDays) {
    rule.everyDays = everyDays;
    if (rule.lastPurchasedAt && everyDays !== null) {
      rule.done = false;
      rule.nextDueAt = new Date(Date.parse(rule.lastPurchasedAt) + everyDays * DAY).toISOString();
    }
  }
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

/** "Buy now": the owner brings a rule's next purchase forward to now (also re-runs a finished one-time rule). */
export function makeDueNow(id: string): PurchaseRule {
  const rule = rules.find((r) => r.id === id);
  if (!rule) throw new GuardError(404, "unknown rule");
  rule.nextDueAt = nowIso();
  rule.active = true;
  rule.done = false;
  saveRules();
  audit.append("owner", "rule.due_now", { ruleId: id, title: rule.title });
  return rule;
}

/** After a successful payment: a "find" rule is pinned to the product the owner approved; a fully bought rule starts
 *  its next cycle in everyDays (a one-time rule is done). */
function advanceRule(record: PaymentRecord, checkout: Checkout | null) {
  const rule = rules.find((r) => r.id === record.proposal.ruleId);
  if (!rule || !isDue(rule)) return;
  const first = checkout?.lineItems[0];
  if (rule.mode === "find" && first && checkout) {
    Object.assign(rule, { mode: "exact", productId: first.productId, supplierId: checkout.supplierId, category: first.category });
    audit.append("guard", "rule.pinned", { ruleId: rule.id, productId: first.productId, supplierId: checkout.supplierId });
  }
  if (itemsForRule(rule, ["succeeded"]) >= rule.quantity) {
    rule.lastPurchasedAt = nowIso();
    if (rule.everyDays === null) rule.done = true;
    else rule.nextDueAt = new Date(Date.now() + rule.everyDays * DAY).toISOString();
    audit.append("guard", "rule.fulfilled", { ruleId: rule.id, paymentId: record.id, nextDueAt: rule.done ? null : rule.nextDueAt });
  }
  saveRules();
}

/** Due rules with items left (autopilot uses this). */
export const dueRules = () => rules.filter((r) => isDue(r) && remaining(r) > 0);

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
  checkouts.clear();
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
    rule: ruleCheck(proposal.ruleId, excludePaymentId),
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
  paymentItems.set(record.id, (checkout?.lineItems ?? []).map((li) => ({ productId: li.productId, quantity: li.quantity })));
  checkouts.set(record.id, checkout);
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
      advanceRule(record, checkouts.get(record.id) ?? null);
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
    rules: rules.map(ruleView),
    autopilot,
    circuit: getCircuit(),
    spentLast7DaysGEL: Math.round(spentLast7DaysGEL() * 100) / 100,
    payments: listPayments().map((p) => ({ ...p, orderId: orderIds.get(p.id) })),
  };
}
