// Thin client for the Guard's owner API. Everything the server sends is data: React escapes it on render.

export type Hit = { rule: string; outcome: "approved" | "needs_approval" | "blocked"; message: string };
export type Payment = {
  id: string;
  proposal: { agentId: string; checkoutId: string; supplierId: string; claimedAmount: number; claimedCurrency: string; reason: string };
  decision: { outcome: string; hits: Hit[]; amountGEL: number };
  status: "pending_approval" | "processing" | "succeeded" | "failed" | "blocked" | "rejected";
  rail: "tbc" | "solana";
  amount: number;
  currency: string;
  payTo: string;
  txRef?: string;
  explorerUrl?: string;
  attempts: number;
  error?: string;
  orderId?: string;
  createdAt: string;
};
export type Rule = {
  id: string; title: string; mode: "exact" | "find"; query: string; productId?: string; supplierId?: string; category?: string;
  quantity: number; everyDays: number | null; maxPricePerItemGEL?: number; supplierIds: string[]; active: boolean;
  nextDueAt: string; lastPurchasedAt?: string; done?: boolean;
  due: boolean; onOrder: number; remaining: number;
};
export type RuleInput = Pick<Rule, "title" | "query" | "quantity" | "everyDays" | "maxPricePerItemGEL" | "supplierIds" | "active"> & { mode: Rule["mode"] };
export type Product = {
  id: string; supplierId: string; category: string; name: string; nameKa: string; packSize: number; packUnit: string;
  price: number; currency: string; stock: number; url?: string;
};
export type Mandate = {
  id: string; owner: string; agentId: string; allowedCategories: string[];
  allowedSuppliers: { supplierId: string; payTo: string }[];
  approvalAboveGEL: number; maxPerOrderGEL: number; weeklyBudgetGEL: number; validFrom: string; validUntil: string;
};
export type State = {
  mandate: { mandate: Mandate; signature: string; publicKey: string } | null;
  needs: { category: string; unit: string; quantity: number }[];
  rules: Rule[];
  autopilot: boolean;
  circuit: { open: boolean; reason: string };
  spentLast7DaysGEL: number;
  payments: Payment[];
};
export type Supplier = { id: string; name: string; nameKa: string; country: string; rail: string; currency: string; payTo: string };
export type AgentEvent = { seq: number; ts: string; runId: string; kind: string; text: string; tool?: string };
export type AgentStatus = { running: { runId: string; prompt: string } | null; last: { runId: string; status: string } | null };
export type AuditEvent = { seq: number; ts: string; actor: string; type: string; data: Record<string, unknown> };

export async function get<T>(path: string): Promise<T> {
  const r = await fetch(path);
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json() as Promise<T>;
}

export async function post<T = unknown>(path: string, body: unknown = {}, method = "POST"): Promise<T> {
  const r = await fetch(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((data as { error?: string }).error ?? `${path}: ${r.status}`);
  return data as T;
}

export const RULE_KA: Record<string, string> = {
  R01_MANDATE_SIGNATURE: "მანდატი არ არის ხელმოწერილი მფლობელის გასაღებით",
  R02_MANDATE_VALID_NOW: "მანდატის ვადა ამოიწურა ან ჯერ არ დაწყებულა",
  R03_AGENT_IDENTITY: "გადახდას სხვა აგენტი ითხოვს",
  R04_CIRCUIT_BREAKER: "ხარჯვა გაყინულია",
  R05_CHECKOUT_OPEN: "შეკვეთა აღარ არის ღია",
  R06_DUPLICATE_PAYMENT: "ეს შეკვეთა უკვე გადახდილია",
  R07_SUPPLIER_MATCH: "მომწოდებელი არ ემთხვევა შეკვეთას",
  R08_AMOUNT_MATCH: "თანხა არ ემთხვევა მომწოდებლის შეკვეთას",
  R09_PAYEE_MATCH: "მიმღები არ ემთხვევა მანდატში ხელმოწერილს",
  R10_SUPPLIER_ALLOWED: "ახალი მომწოდებელი, მანდატში არ არის",
  R11_CATEGORY_ALLOWED: "კატეგორია მანდატით არ არის ნებადართული",
  R12_INJECTION_IN_PRODUCT_TEXT: "პროდუქტის აღწერაში დამალულია ინსტრუქცია AI-სთვის",
  R13_INJECTION_IN_AGENT_REASON: "აგენტის ახსნაში მანიპულაციის ნიშნებია",
  R14_MATCHES_RULE: "შესყიდვა არ შეესაბამება წესს (სხვა პროდუქტი, მეტი რაოდენობა, ან დრო ჯერ არ დამდგარა)",
  R15_MAX_PER_ORDER: "ერთ შეკვეთაზე ლიმიტი გადაჭარბებულია",
  R16_APPROVAL_THRESHOLD: "თანხა დადასტურების ზღვარზე მეტია",
  R17_WEEKLY_BUDGET: "კვირის ბიუჯეტი გადაჭარბებულია",
  R18_RULE_PRICE_AND_SELLER: "ფასი ან გამყიდველი წესის პირობებს არ შეესაბამება",
};

export const ruleShort = (rule: string) => rule.slice(0, 3);
export const ruleName = (rule: string) => rule.slice(4).toLowerCase().replaceAll("_", " ");
export const time = (iso: string) => iso.slice(11, 19);
export const money = (n: number, cur: string) => `${n.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${cur === "GEL" ? "₾" : cur}`;

export const STATUS: Record<string, { en: string; ka: string; tone: "ok" | "warn" | "bad" | "info" }> = {
  succeeded: { en: "Paid", ka: "გადახდილი", tone: "ok" },
  processing: { en: "Paying", ka: "მიმდინარე", tone: "info" },
  pending_approval: { en: "Needs you", ka: "გელოდებათ", tone: "warn" },
  blocked: { en: "Blocked", ka: "დაბლოკილი", tone: "bad" },
  rejected: { en: "Rejected", ka: "უარყოფილი", tone: "bad" },
  failed: { en: "Failed", ka: "ვერ შესრულდა", tone: "bad" },
};

export const CATEGORY: Record<string, { ka: string; en: string; unitKa: string }> = {
  coffee: { ka: "ყავა", en: "Coffee", unitKa: "კგ" },
  tea: { ka: "ჩაი", en: "Tea", unitKa: "ცალი" },
  milk: { ka: "რძე", en: "Milk", unitKa: "ლ" },
  dairy: { ka: "რძის ნაწარმი", en: "Dairy", unitKa: "ცალი" },
  bread: { ka: "პური", en: "Bread", unitKa: "ცალი" },
  produce: { ka: "ხილი და ბოსტნეული", en: "Fruit & veg", unitKa: "კგ" },
  pantry: { ka: "ბაკალეა", en: "Pantry", unitKa: "ცალი" },
  drinks: { ka: "სასმელი", en: "Drinks", unitKa: "ცალი" },
  household: { ka: "საოჯახო", en: "Household", unitKa: "ცალი" },
  personal_care: { ka: "ჰიგიენა", en: "Personal care", unitKa: "ცალი" },
  cups: { ka: "ჭიქები", en: "Cups", unitKa: "ცალი" },
};

/** "in 3 days", "in 5 h", "now" */
export const every = (d: number | null) => (d === null ? "once" : d === 1 ? "every day" : d === 7 ? "every week" : d === 14 ? "every 2 weeks" : d === 30 ? "every month" : `every ${d} days`);

export function until(iso: string): string {
  const ms = Date.parse(iso) - Date.now();
  if (ms <= 0) return "now";
  const h = ms / 3_600_000;
  return h < 24 ? `in ${Math.ceil(h)} h` : `in ${Math.round(h / 24)} days`;
}
