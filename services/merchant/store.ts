// Merchant business logic: catalog, UCP-style checkout, orders, refunds.
// Used by both the REST API (server.ts) and the MCP server (mcp.ts).

import { config } from "../../packages/shared/config.js";
import { newId, nowIso } from "../../packages/shared/http.js";
import type {
  Checkout,
  LineItemInput,
  Order,
  PaymentProof,
  PaymentRequirements,
  Product,
  ProductHit,
  Supplier,
} from "../../packages/shared/types.js";
import { products, suppliers } from "./data.js";
import { refundPayment, verifyPayment } from "./rails.js";
import { bisCredsFromEnv } from "../../packages/shared/tbc-bis.js";

const USDC_DEVNET_MINT = process.env.USDC_DEVNET_MINT ?? "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const CHECKOUT_TTL_MS = 15 * 60 * 1000;

export class MerchantError extends Error {
  constructor(
    public status: number,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const checkouts = new Map<string, Checkout>();
const orders = new Map<string, Order>();
const usedTxRefs = new Map<string, string>(); // txRef -> checkoutId (a payment can only be used once)
export const events: { ts: string; type: string; data: unknown }[] = [];

export function logEvent(type: string, data: unknown) {
  events.push({ ts: nowIso(), type, data });
  if (events.length > 500) events.shift();
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export const listSuppliers = (): Supplier[] => suppliers;

export function getSupplier(id: string): Supplier {
  const s = suppliers.find((x) => x.id === id);
  if (!s) throw new MerchantError(404, `unknown supplier ${id}`);
  return s;
}

// ---------- product links (G2) ----------

// Seller side uses the TBC API (sandbox) when credentials are set; otherwise the mock bank.
const tbcApiOn = () => process.env.TBC_RAIL !== "mock" && !!(bisCredsFromEnv("MERCHANT_TBC") ?? bisCredsFromEnv("TBC"));

/** Public base URL of the seller platform (what owners see and paste). Read at call time. */
export const publicBaseUrl = () => (process.env.MERCHANT_PUBLIC_URL || config.merchantUrl).replace(/\/+$/, "");
export const productUrl = (id: string) => `${publicBaseUrl()}/p/${encodeURIComponent(id)}`;
/** A copy of the product with its public link (the stored object stays as it is: stock changes apply to it). */
const withUrl = (p: Product): Product => ({ ...p, url: productUrl(p.id) });

export function listProducts(filter: { supplierId?: string; category?: string } = {}): Product[] {
  return products
    .filter((p) => (!filter.supplierId || p.supplierId === filter.supplierId) && (!filter.category || p.category === filter.category))
    .map(withUrl);
}

const NOT_NDOBA = "not an Ndoba seller product: the agent can only buy from sellers connected to Ndoba";

/** Hosts our product links can carry: the public URL and the internal merchant URL. */
function ownHosts(): Set<string> {
  const hosts = new Set<string>();
  for (const u of [publicBaseUrl(), config.merchantUrl]) {
    try {
      const h = new URL(u);
      hosts.add(h.host);
      if (h.hostname === "localhost") hosts.add(`127.0.0.1${h.port ? `:${h.port}` : ""}`);
      if (h.hostname === "127.0.0.1") hosts.add(`localhost${h.port ? `:${h.port}` : ""}`);
    } catch {
      /* ignore a malformed env value */
    }
  }
  return hosts;
}

/** G4: a product by id or by its public link (/p/<id>), with its seller. */
export function lookupProduct(ref: { productId?: string; url?: string }): { product: Product; seller: Supplier } {
  let id = ref.productId?.trim();
  if (!id && ref.url) {
    let u: URL;
    try {
      u = new URL(ref.url.trim());
    } catch {
      throw new MerchantError(400, `not a link: ${NOT_NDOBA}`);
    }
    const m = u.pathname.match(/^\/p\/([\w-]+)\/?$/);
    if (!ownHosts().has(u.host) || !m) throw new MerchantError(404, `${u.host} is ${NOT_NDOBA}`);
    id = decodeURIComponent(m[1]);
  }
  if (!id) throw new MerchantError(400, "give productId or url");
  const p = products.find((x) => x.id === id);
  if (!p) throw new MerchantError(404, `unknown product ${id}: ${NOT_NDOBA}`);
  return { product: withUrl(p), seller: getSupplier(p.supplierId) };
}

// ---------- product search (G3) ----------
// Matches the query's words against name, nameKa, tags and category. NEVER against `description`:
// that is untrusted seller text, and an injected description must not be able to win the ranking.

const STOPWORDS = new Set([
  // English filler + units
  "a", "an", "the", "of", "for", "and", "or", "with", "to", "buy", "find", "search", "price", "how", "much",
  "l", "ml", "kg", "g", "pcs", "pack", "liter", "litre", "x",
  // Georgian filler + units ("don't", "what", "costs", "find", "buy" ...)
  "და", "ან", "არ", "რა", "რამდენი", "ღირს", "მოძებნე", "იყიდე", "იყიდო", "მიყიდე", "ვიყიდო", "მინდა", "ერთი",
  "ლ", "მლ", "კგ", "გ", "ც", "ცალი", "ლიტრი",
]);

const CATEGORY_WORDS: Record<string, string[]> = {
  coffee: ["coffee", "ყავა", "ყავის"],
  tea: ["tea", "ჩაი", "ჩაის"],
  milk: ["milk", "რძე", "რძის"],
  dairy: ["dairy", "რძის", "ნაწარმი"],
  bread: ["bread", "bakery", "პური", "პურის", "საცხობი"],
  produce: ["produce", "vegetables", "fruit", "ბოსტნეული", "ხილი"],
  pantry: ["pantry", "grocery", "groceries", "ბაკალეა"],
  drinks: ["drinks", "drink", "beverages", "სასმელი", "სასმელები"],
  household: ["household", "cleaning", "საყოფაცხოვრებო", "დასუფთავება"],
  personal_care: ["personal", "care", "hygiene", "ჰიგიენა"],
  cups: ["cups", "ჭიქა", "ჭიქები"],
};

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w && !/^\d+$/.test(w));

/** Same word, allowing Georgian/English endings: one is a prefix of the other (prefix at least 3 letters). */
function sameWord(q: string, w: string): boolean {
  if (q === w) return true;
  const [short, long] = q.length <= w.length ? [q, w] : [w, q];
  return short.length >= 3 && long.startsWith(short);
}

const round2Gel = (n: number) => Math.round(n * 100) / 100;
export const priceInGel = (p: Product) => round2Gel(p.price * (p.currency === "USDC" ? config.usdcToGel : 1));

export function searchProducts(query: string, opts: { category?: string; maxResults?: number } = {}): ProductHit[] {
  const qWords = [...new Set(words(query))].filter((w) => !STOPWORDS.has(w));
  if (!qWords.length) return [];
  const max = Math.min(Math.max(Math.trunc(opts.maxResults ?? 8), 1), 50);

  const scored = products
    .filter((p) => !opts.category || p.category === opts.category)
    .map((p) => {
      const strong = [...words(p.name), ...words(p.nameKa), ...(p.tags ?? []).flatMap(words)];
      const weak = [p.category, ...(CATEGORY_WORDS[p.category] ?? [])].flatMap(words);
      let score = 0;
      for (const q of qWords) {
        if (strong.some((w) => sameWord(q, w))) score += 2;
        else if (weak.some((w) => sameWord(q, w))) score += 1;
      }
      return { p, score, priceGEL: priceInGel(p) };
    })
    .filter((x) => x.score > 0)
    // best match first; then in stock; then cheaper (in GEL, USDC converted at the demo rate)
    .sort((a, b) => b.score - a.score || Number(b.p.stock > 0) - Number(a.p.stock > 0) || a.priceGEL - b.priceGEL);

  return scored.slice(0, max).map(({ p, priceGEL }) => {
    const seller = getSupplier(p.supplierId);
    return {
      productId: p.id,
      supplierId: p.supplierId,
      supplierName: seller.name,
      name: p.name,
      nameKa: p.nameKa,
      category: p.category,
      packSize: p.packSize,
      packUnit: p.packUnit,
      price: p.price,
      currency: p.currency,
      priceGEL,
      inStock: p.stock > 0,
      url: productUrl(p.id),
    };
  });
}

export function getProduct(id: string): Product {
  const p = products.find((x) => x.id === id);
  if (!p) throw new MerchantError(404, `unknown product ${id}`);
  return p;
}

export function createCheckout(supplierId: string, items: LineItemInput[]): Checkout {
  const supplier = getSupplier(supplierId);
  if (!items.length) throw new MerchantError(400, "no items");
  const lineItems = items.map((it) => {
    const p = getProduct(it.productId);
    if (p.supplierId !== supplierId) throw new MerchantError(400, `${p.id} is not sold by ${supplierId}`);
    if (it.quantity > p.stock) throw new MerchantError(409, `only ${p.stock} of ${p.id} in stock`);
    return {
      productId: p.id,
      quantity: it.quantity,
      name: p.name,
      category: p.category,
      unitPrice: p.price,
      packSize: p.packSize,
      packUnit: p.packUnit,
    };
  });
  const total = round2(lineItems.reduce((s, li) => s + li.unitPrice * li.quantity, 0));
  const id = newId("chk");
  const paymentRequirements: PaymentRequirements = {
    scheme: "exact",
    rail: supplier.rail,
    network: supplier.rail === "tbc" ? (tbcApiOn() ? "tbc-sandbox" : "tbc-mock") : "solana-devnet",
    asset: supplier.currency === "GEL" ? "GEL" : USDC_DEVNET_MINT,
    amount: total,
    currency: supplier.currency,
    payTo: supplier.payTo,
    reference: id,
    expiresAt: new Date(Date.now() + CHECKOUT_TTL_MS).toISOString(),
  };
  const checkout: Checkout = {
    id,
    supplierId,
    lineItems,
    total,
    currency: supplier.currency,
    status: "requires_payment",
    paymentRequirements,
    createdAt: nowIso(),
  };
  checkouts.set(id, checkout);
  logEvent("checkout.created", { checkoutId: id, supplierId, total, currency: supplier.currency });
  return checkout;
}

export function getCheckout(id: string): Checkout {
  const c = checkouts.get(id);
  if (!c) throw new MerchantError(404, `unknown checkout ${id}`);
  if (c.status === "requires_payment" && Date.parse(c.paymentRequirements.expiresAt) < Date.now()) c.status = "expired";
  return c;
}

/**
 * Phase 2 of checkout. Without a payment proof -> 402 Payment Required (x402-style).
 * With a proof -> the merchant verifies it WITH THE RAIL, then creates the order.
 */
// Two callers may deliver the same proof at once (the agent and the Guard). One verification per checkout at a time,
// so a payment can never create two orders.
const completing = new Map<string, Promise<Order>>();

export async function completeCheckout(checkoutId: string, payment?: PaymentProof): Promise<Order> {
  const inFlight = completing.get(checkoutId);
  if (inFlight) {
    await inFlight.catch(() => undefined);
    return completeCheckout(checkoutId, payment); // re-check: now completed (idempotent) or still open
  }
  if (!payment) return completeCheckoutOnce(checkoutId, payment);
  const p = completeCheckoutOnce(checkoutId, payment);
  completing.set(checkoutId, p);
  try {
    return await p;
  } finally {
    completing.delete(checkoutId);
  }
}

async function completeCheckoutOnce(checkoutId: string, payment?: PaymentProof): Promise<Order> {
  const checkout = getCheckout(checkoutId);
  if (checkout.status === "completed" && checkout.orderId) {
    const order = orders.get(checkout.orderId)!;
    if (payment && order.payment.txRef === payment.txRef) return order; // idempotent retry
    throw new MerchantError(409, "checkout already completed");
  }
  if (checkout.status !== "requires_payment") throw new MerchantError(409, `checkout is ${checkout.status}`);
  if (!payment) {
    throw new MerchantError(402, "payment required", { paymentRequirements: checkout.paymentRequirements });
  }
  if (payment.reference !== checkout.id) throw new MerchantError(400, "payment reference does not match checkout");
  const usedBy = usedTxRefs.get(payment.txRef);
  if (usedBy && usedBy !== checkout.id) throw new MerchantError(409, "this payment was already used for another checkout");

  const verdict = await verifyPayment(payment, checkout);
  if (!verdict.ok) {
    logEvent("payment.verification_failed", { checkoutId, reason: verdict.reason });
    throw new MerchantError(402, `payment not accepted: ${verdict.reason}`, {
      paymentRequirements: checkout.paymentRequirements,
    });
  }
  for (const li of checkout.lineItems) getProduct(li.productId).stock -= li.quantity;
  const order: Order = {
    id: newId("ord"),
    checkoutId,
    supplierId: checkout.supplierId,
    lineItems: checkout.lineItems,
    total: checkout.total,
    currency: checkout.currency,
    status: "paid",
    payment,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  orders.set(order.id, order);
  usedTxRefs.set(payment.txRef, checkout.id);
  checkout.status = "completed";
  checkout.orderId = order.id;
  logEvent("order.paid", { orderId: order.id, checkoutId, total: order.total, currency: order.currency, txRef: payment.txRef });
  return order;
}

export function getOrder(id: string): Order {
  const o = orders.get(id);
  if (!o) throw new MerchantError(404, `unknown order ${id}`);
  return o;
}

export const listOrders = (): Order[] => [...orders.values()].reverse();

/** Demo control: simulate delivery (optionally of the wrong item). */
export function deliverOrder(id: string, note = "delivered"): Order {
  const o = getOrder(id);
  if (o.status !== "paid") throw new MerchantError(409, `order is ${o.status}`);
  o.status = "delivered";
  o.updatedAt = nowIso();
  logEvent("order.delivered", { orderId: id, note });
  return o;
}

/** Simple supplier refund policy: paid or delivered orders can be refunded in full with a reason. */
export async function requestRefund(id: string, reason: string): Promise<Order> {
  const o = getOrder(id);
  if (o.status === "refunded") return o;
  if (!["paid", "delivered", "refund_failed"].includes(o.status))
    throw new MerchantError(409, `cannot refund an order that is ${o.status}`);
  if (!reason || reason.trim().length < 3) throw new MerchantError(400, "a refund reason is required");
  o.status = "refund_requested";
  o.refundReason = reason.slice(0, 500);
  o.updatedAt = nowIso();
  logEvent("refund.requested", { orderId: id, reason: o.refundReason });
  const result = await refundPayment(o.payment, o.total, getSupplier(o.supplierId));
  if (result.ok) {
    o.status = "refunded";
    o.refundTxRef = result.refundTxRef;
    logEvent("refund.succeeded", { orderId: id, refundTxRef: result.refundTxRef });
  } else {
    o.status = "refund_failed";
    logEvent("refund.failed", { orderId: id, reason: result.reason });
  }
  o.updatedAt = nowIso();
  return o;
}

export const merchantConfig = { bankUrl: config.bankUrl };
