// THE SHARED CONTRACT. Both workstreams build against these types.
// Change this file only after telling the other side (see docs/TASKS.md, "Rules").

import { z } from "zod";

export const Currency = z.enum(["GEL", "USDC"]);
export type Currency = z.infer<typeof Currency>;

/** Payment rail: the Georgian bank rail (TBC sandbox or mock) or Solana Devnet USDC. */
export const Rail = z.enum(["tbc", "solana"]);
export type Rail = z.infer<typeof Rail>;

export const Category = z.enum(["coffee", "milk", "cups"]);
export type Category = z.infer<typeof Category>;

export const BaseUnit = z.enum(["kg", "l", "pcs"]);
export type BaseUnit = z.infer<typeof BaseUnit>;

// ---------- Merchant side (UCP-style catalog + checkout) ----------

export const Supplier = z.object({
  id: z.string(),
  name: z.string(),
  nameKa: z.string(),
  country: z.string(),
  rail: Rail,
  currency: Currency,
  /** Where this supplier is paid: bank account (tbc) or Solana address (solana). */
  payTo: z.string(),
});
export type Supplier = z.infer<typeof Supplier>;

export const Product = z.object({
  id: z.string(),
  supplierId: z.string(),
  category: Category,
  name: z.string(),
  nameKa: z.string(),
  /** UNTRUSTED text written by the supplier. May contain prompt-injection attempts. */
  description: z.string(),
  packSize: z.number().positive(),
  packUnit: BaseUnit,
  price: z.number().positive(),
  currency: Currency,
  stock: z.number().int().nonnegative(),
});
export type Product = z.infer<typeof Product>;

export const LineItemInput = z.object({
  productId: z.string(),
  quantity: z.number().int().positive(),
});
export type LineItemInput = z.infer<typeof LineItemInput>;

export const LineItem = LineItemInput.extend({
  name: z.string(),
  category: Category,
  unitPrice: z.number(),
  packSize: z.number(),
  packUnit: BaseUnit,
});
export type LineItem = z.infer<typeof LineItem>;

/** x402-style "402 Payment Required" body: what must be paid, to whom, on which rail. */
export const PaymentRequirements = z.object({
  scheme: z.literal("exact"),
  rail: Rail,
  network: z.string(), // "tbc-sandbox" | "tbc-mock" | "solana-devnet"
  asset: z.string(), // "GEL" | USDC mint address
  amount: z.number(),
  currency: Currency,
  payTo: z.string(),
  /** Must be attached to the payment (bank reference / Solana memo) = checkout id. */
  reference: z.string(),
  expiresAt: z.string(),
});
export type PaymentRequirements = z.infer<typeof PaymentRequirements>;

export const CheckoutStatus = z.enum(["requires_payment", "completed", "canceled", "expired"]);
export const Checkout = z.object({
  id: z.string(),
  supplierId: z.string(),
  lineItems: z.array(LineItem),
  total: z.number(),
  currency: Currency,
  status: CheckoutStatus,
  paymentRequirements: PaymentRequirements,
  orderId: z.string().optional(),
  createdAt: z.string(),
});
export type Checkout = z.infer<typeof Checkout>;

/** Proof the buyer hands to the merchant after paying. The merchant verifies it with the rail itself. */
export const PaymentProof = z.object({
  rail: Rail,
  reference: z.string(),
  txRef: z.string(),
});
export type PaymentProof = z.infer<typeof PaymentProof>;

export const OrderStatus = z.enum([
  "paid",
  "delivered",
  "refund_requested",
  "refunded",
  "refund_failed",
]);
export const Order = z.object({
  id: z.string(),
  checkoutId: z.string(),
  supplierId: z.string(),
  lineItems: z.array(LineItem),
  total: z.number(),
  currency: Currency,
  status: OrderStatus,
  payment: PaymentProof,
  refundTxRef: z.string().optional(),
  refundReason: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Order = z.infer<typeof Order>;

// ---------- Owner side (AP2-style mandate) ----------

export const Mandate = z.object({
  id: z.string(),
  owner: z.string(),
  agentId: z.string(),
  allowedCategories: z.array(Category),
  /** Suppliers the agent may buy from without asking, WITH the account/address they may be paid to.
   *  Signing the payee protects against "payee swap" attacks. */
  allowedSuppliers: z.array(z.object({ supplierId: z.string(), payTo: z.string() })),
  /** Above this amount (GEL) a single order needs the owner's approval. */
  approvalAboveGEL: z.number().nonnegative(),
  /** Hard cap per order (GEL). Above it: blocked, not even approvable. */
  maxPerOrderGEL: z.number().positive(),
  /** Rolling 7-day budget (GEL). Exceeding it needs approval. */
  weeklyBudgetGEL: z.number().positive(),
  validFrom: z.string(),
  validUntil: z.string(),
});
export type Mandate = z.infer<typeof Mandate>;

export const SignedMandate = z.object({
  mandate: Mandate,
  publicKey: z.string(), // ed25519, PEM (SPKI)
  signature: z.string(), // base64 over canonical JSON of `mandate`
});
export type SignedMandate = z.infer<typeof SignedMandate>;

// ---------- Purchase rules (trusted, set by the owner) ----------

/** A repeated purchase the owner delegates: what, how much, how often, at what price, from whom.
 *  The agent repeats it when it comes due; the Guard checks every order against it. */
export const PurchaseRuleInput = z.object({
  title: z.string().min(1).max(80),
  category: Category,
  /** How much per purchase, in the category's base unit (kg, l, pcs). */
  quantity: z.number().positive(),
  /** How often: the rule comes due again this many days after a purchase. */
  everyDays: z.number().int().min(1).max(365),
  /** Optional price ceiling per base unit (GEL). Above it the owner is asked. */
  maxUnitPriceGEL: z.number().positive().optional(),
  /** Preferred sellers for this rule; empty = any seller allowed by the mandate. Others need the owner. */
  supplierIds: z.array(z.string()).default([]),
  active: z.boolean().default(true),
});
export type PurchaseRuleInput = z.infer<typeof PurchaseRuleInput>;

export const PurchaseRule = PurchaseRuleInput.extend({
  id: z.string(),
  unit: BaseUnit,
  /** From this moment the rule is due (ISO). Moved forward by everyDays after each successful purchase. */
  nextDueAt: z.string(),
  lastPurchasedAt: z.string().optional(),
});
export type PurchaseRule = z.infer<typeof PurchaseRule>;

/** What is due now for one category, derived from the rules (never from the agent). */
export const Need = z.object({
  category: Category,
  quantity: z.number().nonnegative(), // in base unit, still to buy this cycle
  unit: BaseUnit,
  ruleId: z.string().optional(),
  maxUnitPriceGEL: z.number().optional(),
  supplierIds: z.array(z.string()).optional(),
});
export type Need = z.infer<typeof Need>;

// ---------- Guard ----------

/** What the agent asks the Guard for. The Guard re-checks everything against the merchant itself. */
export const PaymentProposal = z.object({
  mandateId: z.string(),
  agentId: z.string(),
  checkoutId: z.string(),
  supplierId: z.string(),
  /** What the agent believes the total is. Must match the real checkout. */
  claimedAmount: z.number(),
  claimedCurrency: Currency,
  /** Agent's explanation (shown to the owner, scanned for injection). */
  reason: z.string(),
});
export type PaymentProposal = z.infer<typeof PaymentProposal>;

export const GuardOutcome = z.enum(["approved", "needs_approval", "blocked"]);
export type GuardOutcome = z.infer<typeof GuardOutcome>;

export const RuleHit = z.object({
  rule: z.string(),
  outcome: GuardOutcome,
  message: z.string(),
});
export type RuleHit = z.infer<typeof RuleHit>;

export const GuardDecision = z.object({
  outcome: GuardOutcome,
  hits: z.array(RuleHit),
  amountGEL: z.number(),
});
export type GuardDecision = z.infer<typeof GuardDecision>;

export const PaymentStatus = z.enum([
  "pending_approval",
  "processing",
  "succeeded",
  "failed",
  "blocked",
  "rejected", // owner said no
]);
export type PaymentStatus = z.infer<typeof PaymentStatus>;

export const PaymentRecord = z.object({
  id: z.string(),
  proposal: PaymentProposal,
  decision: GuardDecision,
  status: PaymentStatus,
  rail: Rail,
  amount: z.number(),
  currency: Currency,
  payTo: z.string(),
  txRef: z.string().optional(),
  explorerUrl: z.string().optional(),
  attempts: z.number().int(),
  error: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PaymentRecord = z.infer<typeof PaymentRecord>;

// ---------- Audit ----------

export const AuditEvent = z.object({
  seq: z.number().int(),
  ts: z.string(),
  actor: z.string(), // "agent" | "guard" | "owner" | "merchant" | "bank" | "rail:solana" ...
  type: z.string(),
  data: z.record(z.string(), z.unknown()),
  prevHash: z.string(),
  hash: z.string(),
});
export type AuditEvent = z.infer<typeof AuditEvent>;
