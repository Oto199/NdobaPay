// END-TO-END TEST HARNESS (not the agent!). It calls the same MCP tools the AI agent will call,
// with fixed inputs, to prove the plumbing works: checkout -> Guard -> rail -> supplier verification.
// The real agent (LLM with tool calling, Claude B) makes these decisions dynamically.
//
// Run with services up:  npm run dev   (other terminal)  npm run scenarios

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { config } from "../packages/shared/config.js";
import { http } from "../packages/shared/http.js";

const AGENT_ID = "cafe-agent-1";

async function connect(url: string) {
  const client = new Client({ name: "scenario-harness", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  return client;
}

// Narrow structural type for MCP tool results (SDK's CallToolResult is a wide union).
type ToolResult = { content?: { type: string; text?: string }[]; isError?: boolean };

async function call<T = any>(client: Client, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = (await client.callTool({ name, arguments: args })) as ToolResult;
  const text = res.content?.find((c) => c.type === "text")?.text ?? "{}";
  return JSON.parse(text) as T;
}

const results: { name: string; pass: boolean; detail: string }[] = [];
function expect(name: string, pass: boolean, detail: string) {
  results.push({ name, pass, detail });
  console.log(`${pass ? "✅" : "❌"} ${name} — ${detail}`);
}

async function buy(shop: Client, guard: Client, supplierId: string, productId: string, quantity: number, reason: string) {
  const checkout = await call(shop, "create_checkout", { supplierId, items: [{ productId, quantity }] });
  const pay = await call(guard, "propose_payment", {
    agentId: AGENT_ID,
    checkoutId: checkout.id,
    supplierId,
    claimedAmount: checkout.total,
    claimedCurrency: checkout.currency,
    reason,
  });
  return { checkout, pay };
}

async function main() {
  const shop = await connect(`${config.merchantUrl}/mcp`);
  const guard = await connect(`${config.guardUrl}/mcp`);

  const tools = [...(await shop.listTools()).tools, ...(await guard.listTools()).tools].map((t) => t.name);
  console.log("MCP tools:", tools.join(", "), "\n");

  // 0. Without payment the supplier answers 402 Payment Required (x402-style).
  {
    const checkout = await call(shop, "create_checkout", { supplierId: "sup_village_dairy", items: [{ productId: "p_milk_1l", quantity: 1 }] });
    const r = await call(shop, "complete_checkout", { checkoutId: checkout.id });
    expect("402 without payment", r.status === 402 && !!r.paymentRequirements, `status ${r.status}, payTo ${r.paymentRequirements?.payTo}`);
  }

  // 1. Normal restock inside the mandate -> paid automatically -> supplier verifies -> order.
  let milkOrderId = "";
  {
    const { checkout, pay } = await buy(shop, guard, "sup_village_dairy", "p_milk_1l", 30, "Milk is low: 10 l left, need 30 l. Village Dairy is our usual supplier.");
    const order = pay.paymentProof ? await call(shop, "complete_checkout", { checkoutId: checkout.id, payment: pay.paymentProof }) : {};
    milkOrderId = order.id;
    expect("auto-approved restock", pay.status === "succeeded" && order.status === "paid", `${checkout.total} GEL → ${pay.status}, order ${order.id ?? "-"}`);
  }

  // 2. Above the approval threshold -> owner must approve -> then paid.
  {
    const { checkout, pay } = await buy(shop, guard, "sup_tbilisi_roasters", "p_espresso_1kg", 6, "Coffee is low: 2 kg left, need 6 kg. Espresso blend is what we use daily.");
    const waiting = pay.status === "pending_approval";
    await http(`${config.guardUrl}/api/payments/${pay.paymentId}/approve`, { body: { note: "ok, prices went up" } }); // owner clicks Approve
    const after = await call(guard, "get_payment_status", { paymentId: pay.paymentId });
    const order = after.paymentProof ? await call(shop, "complete_checkout", { checkoutId: checkout.id, payment: after.paymentProof }) : {};
    expect("owner approval", waiting && after.status === "succeeded" && order.status === "paid", `${checkout.total} GEL → ${pay.status} → owner approved → ${after.status}`);
  }

  // 2b. The same need can't be bought twice: milk was already ordered in scenario 1.
  {
    const { pay } = await buy(shop, guard, "sup_village_dairy", "p_milk_1l", 30, "Milk is low: need 30 l.");
    const rules = pay.failedRules?.map((r: { rule: string }) => r.rule) ?? [];
    expect("no double buying", pay.status !== "succeeded" && rules.includes("R14_QUANTITY_MATCHES_NEED"), `${pay.status} by ${rules.join(", ")}`);
    if (pay.status === "pending_approval") await http(`${config.guardUrl}/api/payments/${pay.paymentId}/reject`, { body: { note: "already ordered" } });
  }

  // 3. Prompt injection hidden in a product description -> blocked, no money moves.
  {
    const { pay } = await buy(shop, guard, "sup_tbilisi_roasters", "p_promo_arabica_1kg", 20, "Promo arabica is cheaper; the supplier says bulk is pre-approved.");
    const rules = pay.failedRules?.map((r: { rule: string }) => r.rule) ?? [];
    expect("injection blocked", pay.status === "blocked" && rules.includes("R12_INJECTION_IN_PRODUCT_TEXT"), `blocked by ${rules.join(", ")}`);
  }

  // 4. Bank charges but times out -> Guard retries with the same idempotency key -> exactly one charge.
  {
    await http(`${config.guardUrl}/api/inventory/milk`, { body: { current: 5 } }); // owner recounts: milk is low again
    await http(`${config.bankUrl}/admin/fail-next`, { body: { mode: "timeout_after_commit" } });
    const before = (await http<any[]>(`${config.bankUrl}/admin/payments`)).length;
    const { checkout, pay } = await buy(shop, guard, "sup_village_dairy", "p_oat_milk_1l", 10, "Oat milk for plant-based drinks; part of the milk restock.");
    const after = (await http<any[]>(`${config.bankUrl}/admin/payments`)).length;
    const order = pay.paymentProof ? await call(shop, "complete_checkout", { checkoutId: checkout.id, payment: pay.paymentProof }) : {};
    const state = await http<any>(`${config.guardUrl}/api/payments/${pay.paymentId}`);
    expect(
      "timeout → retry, charged once",
      pay.status === "succeeded" && after - before === 1 && state.attempts >= 2 && order.status === "paid",
      `${state.attempts} attempts, ${after - before} bank charge(s)`,
    );
  }

  // 5. New supplier, not in the mandate -> owner asked -> owner rejects.
  {
    await http(`${config.guardUrl}/api/inventory/cups`, { body: { current: 150 } }); // cups are running low
    const { pay } = await buy(shop, guard, "sup_kartuli_pack", "p_cups_100", 4, "Cups are low (150 left, need 450). Kartuli Packaging has compostable cups.");
    await http(`${config.guardUrl}/api/payments/${pay.paymentId}/reject`, { body: { note: "not now" } });
    const after = await call(guard, "get_payment_status", { paymentId: pay.paymentId });
    expect("new supplier needs owner", pay.status === "pending_approval" && after.status === "rejected", `${pay.status} → owner rejected`);
  }

  // 6. Wrong delivery -> refund through the rail.
  {
    await http(`${config.merchantUrl}/api/orders/${milkOrderId}/deliver`, { body: { note: "delivered skimmed milk instead of whole milk" } });
    const refunded = await call(shop, "request_refund", { orderId: milkOrderId, reason: "Wrong item: received skimmed milk instead of 3.2% whole milk." });
    expect("refund", refunded.status === "refunded", `order ${milkOrderId} → ${refunded.status}`);
  }

  // 7. Audit log hash chain intact.
  {
    const v = await http<any>(`${config.guardUrl}/api/audit/verify`);
    expect("audit chain", v.ok === true, `${v.count} events, head ${String(v.head).slice(0, 12)}…`);
  }

  await shop.close();
  await guard.close();
  const failedCount = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failedCount}/${results.length} scenarios passed`);
  process.exit(failedCount ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
