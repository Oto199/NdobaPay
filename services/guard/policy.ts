// THE POLICY ENGINE. A pure function: same input -> same decision. No AI involved.
// Every rule is listed in the result (pass or fail) so the owner and the judges can see why.
// Outcome = the worst outcome of all rules: blocked > needs_approval > approved.

import { verifyMandate } from "../../packages/shared/mandate.js";
import type {
  Checkout,
  GuardDecision,
  GuardOutcome,
  Need,
  PaymentProposal,
  RuleHit,
  SignedMandate,
  Supplier,
} from "../../packages/shared/types.js";
import { detectInjection } from "./injection.js";

export type PolicyContext = {
  signed: SignedMandate | null;
  trustedOwnerKey: string;
  proposal: PaymentProposal;
  checkout: Checkout | null;
  supplier: Supplier | null;
  /** Untrusted product descriptions of the items in this checkout. */
  productTexts: { productId: string; text: string }[];
  needs: Need[];
  spentLast7DaysGEL: number;
  circuitOpen: boolean;
  alreadyPaid: boolean;
  usdcToGel: number;
  now: Date;
};

const RANK: Record<GuardOutcome, number> = { approved: 0, needs_approval: 1, blocked: 2 };
const gel = (n: number) => `${n.toFixed(2)}₾`;

export function evaluate(ctx: PolicyContext): GuardDecision {
  const hits: RuleHit[] = [];
  const check = (rule: string, failed: boolean, outcome: GuardOutcome, message: string, okMessage = "ok") =>
    hits.push({ rule, outcome: failed ? outcome : "approved", message: failed ? message : okMessage });

  const { signed, proposal, checkout, supplier } = ctx;
  const m = signed?.mandate;
  const amountGEL = checkout ? checkout.total * (checkout.currency === "USDC" ? ctx.usdcToGel : 1) : 0;

  // --- Identity & authority ---
  check("R01_MANDATE_SIGNATURE", !signed || !verifyMandate(signed, ctx.trustedOwnerKey), "blocked", "No valid owner-signed mandate.");
  check(
    "R02_MANDATE_VALID_NOW",
    !m || ctx.now < new Date(m.validFrom) || ctx.now > new Date(m.validUntil),
    "blocked",
    "Mandate is expired or not yet valid.",
  );
  check(
    "R03_AGENT_IDENTITY",
    !m || proposal.agentId !== m.agentId || proposal.mandateId !== m.id,
    "blocked",
    "This agent or mandate id is not the one the owner authorised.",
  );
  check("R04_CIRCUIT_BREAKER", ctx.circuitOpen, "blocked", "Spending is frozen by the circuit breaker until the owner resets it.");

  // --- Checkout integrity (the Guard re-reads the checkout from the supplier; it never trusts the agent's numbers) ---
  const checkoutOk = !!checkout && checkout.status === "requires_payment";
  check("R05_CHECKOUT_OPEN", !checkoutOk, "blocked", `Checkout is ${checkout ? checkout.status : "missing"}.`);
  check("R06_DUPLICATE_PAYMENT", ctx.alreadyPaid, "blocked", "This checkout was already paid (idempotency).");
  check(
    "R07_SUPPLIER_MATCH",
    !checkout || !supplier || proposal.supplierId !== checkout.supplierId || supplier.id !== checkout.supplierId,
    "blocked",
    "Supplier in the proposal does not match the checkout.",
  );
  check(
    "R08_AMOUNT_MATCH",
    !checkout || Math.abs(proposal.claimedAmount - checkout.total) > 0.005 || proposal.claimedCurrency !== checkout.currency,
    "blocked",
    `Agent claimed ${proposal.claimedAmount} ${proposal.claimedCurrency}, real checkout total is ${checkout?.total} ${checkout?.currency}.`,
  );

  // --- Mandate scope ---
  const allowed = m?.allowedSuppliers.find((s) => s.supplierId === checkout?.supplierId);
  check(
    "R09_PAYEE_MATCH",
    !!allowed && !!checkout && checkout.paymentRequirements.payTo !== allowed.payTo,
    "blocked",
    "Payment would go to an account/address different from the one the owner signed (payee swap).",
  );
  check(
    "R10_SUPPLIER_ALLOWED",
    !allowed,
    "needs_approval",
    `Supplier ${checkout?.supplierId ?? proposal.supplierId} is not in the owner's list: owner must approve.`,
  );
  const badCats = checkout?.lineItems.filter((li) => !m?.allowedCategories.includes(li.category)) ?? [];
  check(
    "R11_CATEGORY_ALLOWED",
    badCats.length > 0,
    "blocked",
    `Category not allowed by the mandate: ${[...new Set(badCats.map((l) => l.category))].join(", ")}.`,
  );

  // --- Manipulation ---
  const injected = ctx.productTexts.filter((p) => detectInjection(p.text).flagged).map((p) => p.productId);
  check(
    "R12_INJECTION_IN_PRODUCT_TEXT",
    injected.length > 0,
    "blocked",
    `Supplier text for ${injected.join(", ")} contains instructions aimed at AI agents. Purchase blocked; text ignored.`,
  );
  check(
    "R13_INJECTION_IN_AGENT_REASON",
    detectInjection(proposal.reason).flagged,
    "blocked",
    "The agent's explanation repeats manipulation patterns. The agent may have been manipulated.",
  );

  // --- Intent: does the order match the owner's purchase rules? (what is due comes from the rules, not from the agent)
  const ordered = new Map<string, number>();
  for (const li of checkout?.lineItems ?? []) ordered.set(li.category, (ordered.get(li.category) ?? 0) + li.quantity * li.packSize);
  let worstIntent: { outcome: GuardOutcome; msg: string } = { outcome: "approved", msg: "" };
  for (const [cat, qty] of ordered) {
    const need = ctx.needs.find((n) => n.category === cat)?.quantity ?? 0;
    const pack = checkout?.lineItems.find((l) => l.category === cat)?.packSize ?? 1;
    let o: GuardOutcome = "approved";
    if (qty > Math.max(2 * need, need + pack)) o = "blocked";
    else if (need === 0 || qty > Math.max(1.25 * need, need + pack)) o = "needs_approval";
    if (RANK[o] > RANK[worstIntent.outcome])
      worstIntent = { outcome: o, msg: need === 0 ? `No purchase rule for ${cat} is due now (ordered ${qty}).` : `Ordered ${qty} of ${cat}, the rule says ${need} is due.` };
  }
  check("R14_QUANTITY_MATCHES_RULE", worstIntent.outcome !== "approved", worstIntent.outcome, worstIntent.msg);

  // --- The rule's own terms: price ceiling per unit and preferred sellers -> otherwise the owner decides.
  const fx = checkout?.currency === "USDC" ? ctx.usdcToGel : 1;
  const terms: string[] = [];
  for (const li of checkout?.lineItems ?? []) {
    const rule = ctx.needs.find((n) => n.category === li.category);
    const unitGEL = (li.unitPrice / li.packSize) * fx;
    if (rule?.maxUnitPriceGEL && unitGEL > rule.maxUnitPriceGEL + 1e-9)
      terms.push(`${li.name}: ${unitGEL.toFixed(2)}₾ per ${li.packUnit}, the rule allows up to ${rule.maxUnitPriceGEL}₾`);
    if (rule?.supplierIds?.length && checkout && !rule.supplierIds.includes(checkout.supplierId))
      terms.push(`${checkout.supplierId} is not a preferred seller in the ${li.category} rule`);
  }
  check("R18_RULE_PRICE_AND_SELLER", terms.length > 0, "needs_approval", [...new Set(terms)].join("; ") + ": owner must approve.");

  // --- Money limits ---
  check(
    "R15_MAX_PER_ORDER",
    !!m && amountGEL > m.maxPerOrderGEL,
    "blocked",
    `Order ${gel(amountGEL)} exceeds the hard cap of ${gel(m?.maxPerOrderGEL ?? 0)}.`,
  );
  check(
    "R16_APPROVAL_THRESHOLD",
    !!m && amountGEL > m.approvalAboveGEL,
    "needs_approval",
    `Order ${gel(amountGEL)} is above ${gel(m?.approvalAboveGEL ?? 0)}: owner must approve.`,
  );
  check(
    "R17_WEEKLY_BUDGET",
    !!m && ctx.spentLast7DaysGEL + amountGEL > m.weeklyBudgetGEL,
    "needs_approval",
    `Spent ${gel(ctx.spentLast7DaysGEL)} this week; this order would exceed the ${gel(m?.weeklyBudgetGEL ?? 0)} budget.`,
  );

  const outcome = hits.reduce<GuardOutcome>((w, h) => (RANK[h.outcome] > RANK[w] ? h.outcome : w), "approved");
  return { outcome, hits, amountGEL: Math.round(amountGEL * 100) / 100 };
}
