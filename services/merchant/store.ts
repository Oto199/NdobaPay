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
  Supplier,
} from "../../packages/shared/types.js";
import { products, suppliers } from "./data.js";
import { refundPayment, verifyPayment } from "./rails.js";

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

export function listProducts(filter: { supplierId?: string; category?: string } = {}): Product[] {
  return products.filter(
    (p) => (!filter.supplierId || p.supplierId === filter.supplierId) && (!filter.category || p.category === filter.category),
  );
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
    network: supplier.rail === "tbc" ? "tbc-mock" : "solana-devnet",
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
