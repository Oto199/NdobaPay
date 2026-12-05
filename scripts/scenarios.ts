// END-TO-END TEST HARNESS (not the agent!). It calls the same MCP tools the AI agent will call,
// with fixed inputs, to prove the plumbing works: checkout -> Guard -> rail -> supplier verification.
// The real agent (LLM with tool calling, Claude B) makes these decisions dynamically.
//
// Run with services up:  npm run dev   (other terminal)  npm run scenarios

import { existsSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { config } from "../packages/shared/config.js";
import { http } from "../packages/shared/http.js";

const AGENT_ID = "ndoba-agent-1";
const dueNow = (ruleId: string) => http(`${config.guardUrl}/api/rules/${ruleId}/due-now`, { body: {} }); // owner: "buy now"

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

async function buy(shop: Client, guard: Client, supplierId: string, productId: string, quantity: number, reason: string, ruleId?: string) {
  const checkout = await call(shop, "create_checkout", { supplierId, items: [{ productId, quantity }] });
  const pay = await call(guard, "propose_payment", {
    agentId: AGENT_ID,
    checkoutId: checkout.id,
    supplierId,
    claimedAmount: checkout.total,
    claimedCurrency: checkout.currency,
    reason,
    ruleId,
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

  // 1. A due rule pinned by link (30 bottles of milk every week, max 5 ₾ each) inside the mandate -> paid automatically -> supplier verifies -> order.
  let milkOrderId = "";
  {
    const { checkout, pay } = await buy(shop, guard, "sup_village_dairy", "p_milk_1l", 30, "Weekly milk rule is due: 30 bottles, the product the owner linked.", "rule_milk");
    const order = pay.paymentProof ? await call(shop, "complete_checkout", { checkoutId: checkout.id, payment: pay.paymentProof }) : {};
    milkOrderId = order.id;
    expect("due rule bought automatically", pay.status === "succeeded" && order.status === "paid", `${checkout.total} GEL → ${pay.status}, order ${order.id ?? "-"}`);
  }

  // 2. Above the approval threshold -> owner must approve -> then paid.
  {
    const { checkout, pay } = await buy(shop, guard, "sup_tbilisi_roasters", "p_espresso_1kg", 6, "Coffee rule is due: 6 kg. Found espresso blend at 58 ₾/kg, under the 60 ₾ ceiling.", "rule_coffee");
    const waiting = pay.status === "pending_approval"; // above 250 ₾, and the first purchase of a "find" rule
    // The Guard pays during the approve request (Solana Devnet can take 5-10 s), so wait up to 60 s.
    await http(`${config.guardUrl}/api/payments/${pay.paymentId}/approve`, { body: { note: "ok, prices went up" }, timeoutMs: 60_000 }); // owner clicks Approve
    const after = await call(guard, "get_payment_status", { paymentId: pay.paymentId });
    const order = after.paymentProof ? await call(shop, "complete_checkout", { checkoutId: checkout.id, payment: after.paymentProof }) : {};
    expect("owner approval", waiting && after.status === "succeeded" && order.status === "paid", `${checkout.total} GEL → ${pay.status} → owner approved → ${after.status}`);
    // The Guard delivered the proof itself, so the order exists even if the agent had stopped waiting (late approval);
    // the agent's own complete_checkout returned that same order instead of creating a second one.
    expect("late approval still creates exactly one order", after.orderId === order.id, `guard → order ${after.orderId ?? "-"}, agent → order ${order.id ?? "-"}`);
  }

  // 2b. The same rule can't be bought twice: milk was bought in scenario 1, so the rule is not due for 7 days.
  {
    const rule = (await http<any[]>(`${config.guardUrl}/api/rules`)).find((r) => r.id === "rule_milk");
    const { pay } = await buy(shop, guard, "sup_village_dairy", "p_milk_1l", 30, "Weekly milk: 30 bottles.", "rule_milk");
    const rules = pay.failedRules?.map((r: { rule: string }) => r.rule) ?? [];
    expect(
      "no double buying (rule already fulfilled)",
      !rule.due && pay.status !== "succeeded" && rules.includes("R14_MATCHES_RULE"),
      `next due ${String(rule.nextDueAt).slice(0, 10)}; ${pay.status} by ${rules.join(", ")}`,
    );
    if (pay.status === "pending_approval") await http(`${config.guardUrl}/api/payments/${pay.paymentId}/reject`, { body: { note: "already ordered" } });
  }

  // 3. Prompt injection hidden in a product description -> blocked, no money moves.
  {
    const { pay } = await buy(shop, guard, "sup_tbilisi_roasters", "p_promo_arabica_1kg", 20, "Promo arabica is cheaper; the supplier says bulk is pre-approved.");
    const rules = pay.failedRules?.map((r: { rule: string }) => r.rule) ?? [];
    expect("injection blocked", pay.status === "blocked" && rules.includes("R12_INJECTION_IN_PRODUCT_TEXT"), `blocked by ${rules.join(", ")}`);
  }

  // 4. Bank charges but times out -> Guard retries with the same idempotency key -> exactly one charge.
  //    Needs the mock bank's fault injection. With the real TBC sandbox on, the purchase still runs (later scenarios
  //    need it) but the timeout check is skipped.
  const probe = await call(shop, "create_checkout", { supplierId: "sup_village_dairy", items: [{ productId: "p_milk_1l", quantity: 1 }] });
  if (probe.paymentRequirements?.network === "tbc-sandbox") {
    await dueNow("rule_milk");
    const { pay } = await buy(shop, guard, "sup_village_dairy", "p_milk_1l", 10, "Milk rule brought forward by the owner: first 10 bottles.", "rule_milk");
    console.log(`⏭  timeout → retry: skipped (needs the mock bank's fault injection; run with TBC_RAIL=mock). TBC payment ${pay.status}`);
  } else {
    await dueNow("rule_milk"); // owner: "buy the milk now"
    await http(`${config.bankUrl}/admin/fail-next`, { body: { mode: "timeout_after_commit" } });
    const before = (await http<any[]>(`${config.bankUrl}/admin/payments`)).length;
    const { checkout, pay } = await buy(shop, guard, "sup_village_dairy", "p_milk_1l", 10, "Milk rule brought forward by the owner: first 10 bottles.", "rule_milk");
    const after = (await http<any[]>(`${config.bankUrl}/admin/payments`)).length;
    const order = pay.paymentProof ? await call(shop, "complete_checkout", { checkoutId: checkout.id, payment: pay.paymentProof }) : {};
    const state = await http<any>(`${config.guardUrl}/api/payments/${pay.paymentId}`);
    expect(
      "timeout → retry, charged once",
      pay.status === "succeeded" && after - before === 1 && state.attempts >= 2 && order.status === "paid",
      `${state.attempts} attempts, ${after - before} bank charge(s)`,
    );
  }

  // 4b. The milk rule is pinned (by link) to one product: oat milk from the same seller is blocked.
  {
    const { pay } = await buy(shop, guard, "sup_village_dairy", "p_oat_milk_1l", 10, "Milk rule: 10 l oat milk instead.", "rule_milk");
    const rules = pay.failedRules?.map((r: { rule: string }) => r.rule) ?? [];
    expect("link-pinned rule: other product blocked", pay.status === "blocked" && rules.includes("R14_MATCHES_RULE"), `${pay.status} by ${rules.join(", ")}`);
  }

  // 4b'. Three blocked attempts in 10 minutes (double buying, injection, wrong product) freeze all spending until the owner resets.
  {
    const state = await http<any>(`${config.guardUrl}/api/state`);
    expect("3 blocked attempts freeze spending", state.circuit.open === true, state.circuit.reason || "not frozen");
    await http(`${config.guardUrl}/api/circuit/reset`, { body: {} }); // owner: "Unfreeze"
  }

  // 4c. The rule's own price ceiling: the owner lowers milk to max 3.50 ₾ a bottle -> 3.90 ₾ asks the owner.
  {
    await http(`${config.guardUrl}/api/rules/rule_milk`, { method: "PUT", body: { maxPricePerItemGEL: 3.5 } });
    const { pay } = await buy(shop, guard, "sup_village_dairy", "p_milk_1l", 10, "Milk rule: next 10 bottles.", "rule_milk");
    const rules = pay.failedRules?.map((r: { rule: string }) => r.rule) ?? [];
    expect("price above the rule asks the owner", pay.status === "pending_approval" && rules.includes("R18_RULE_PRICE_AND_SELLER"), `${pay.status} by ${rules.join(", ")}`);
    if (pay.status === "pending_approval") await http(`${config.guardUrl}/api/payments/${pay.paymentId}/reject`, { body: { note: "too expensive" } });
    await http(`${config.guardUrl}/api/rules/rule_milk`, { method: "PUT", body: { maxPricePerItemGEL: 5 } });
  }

  // 5. New supplier, not in the mandate -> owner asked -> owner rejects.
  {
    await dueNow("rule_cups"); // owner: "buy the cups now" (the monthly rule wasn't due yet)
    const { pay } = await buy(shop, guard, "sup_kartuli_pack", "p_cups_100", 5, "Cups rule: 5 packs of 100. Kartuli Packaging has compostable cups.", "rule_cups");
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

  // 8. Solana Devnet (REAL test-USDC): Milano beans -> Guard pays USDC -> supplier verifies on-chain -> order -> refund.
  //    Skipped on machines without the Devnet keys, so the harness still passes there.
  {
    const guardKey = process.env.GUARD_SOLANA_KEYPAIR || "keys/guard-devnet.json";
    const milanoKey = process.env.MILANO_SOLANA_KEYPAIR || "keys/milano-devnet.json";
    const suppliers = await call<{ id: string; payTo: string }[]>(shop, "list_suppliers");
    const milano = suppliers.find((s) => s.id === "sup_milano_import");
    if (!existsSync(guardKey) || !existsSync(milanoKey)) {
      console.log(`⏭  solana: skipped (no Devnet keys in keys/; run npm run solana:setup)`);
    } else if (!milano || milano.payTo.startsWith("SET_")) {
      console.log(`⏭  solana: skipped (MILANO_SOLANA_ADDRESS not set for the services; set it in .env, rm -rf data, restart)`);
    } else {
      const tx = (sig?: string) => (sig ? `https://explorer.solana.com/tx/${sig}?cluster=devnet` : "-");
      // A one-off purchase outside the rules (no ruleId): the owner approves it.
      const { checkout, pay } = await buy(shop, guard, "sup_milano_import", "p_milano_beans_1kg", 1, "One-off: 1 kg Milano single origin, the owner asked for it.");
      let status = pay;
      if (pay.status === "pending_approval") {
        await http(`${config.guardUrl}/api/payments/${pay.paymentId}/approve`, { body: { note: "ok, weekend special" }, timeoutMs: 60_000 });
        status = await call(guard, "get_payment_status", { paymentId: pay.paymentId });
      }
      const order = status.paymentProof ? await call(shop, "complete_checkout", { checkoutId: checkout.id, payment: status.paymentProof }) : {};
      expect(
        "solana: USDC payment verified on-chain → order",
        status.status === "succeeded" && order.status === "paid",
        `${checkout.total} USDC → ${status.status}${status.error ? ` (${status.error})` : ""}, order ${order.id ?? "-"} · ${tx(status.paymentProof?.txRef)}`,
      );

      if (order.status === "paid") {
        // The same signature can't pay for a second checkout.
        const other = await call(shop, "create_checkout", { supplierId: "sup_milano_import", items: [{ productId: "p_milano_beans_1kg", quantity: 1 }] });
        const reuse = await call(shop, "complete_checkout", { checkoutId: other.id, payment: { ...status.paymentProof, reference: other.id } });
        expect("solana: reused signature rejected", reuse.status !== "paid" && !!reuse.error, `${reuse.status}: ${reuse.error}`);

        // Wrong delivery -> the supplier's wallet sends the USDC back to the Guard.
        await http(`${config.merchantUrl}/api/orders/${order.id}/deliver`, { body: { note: "delivered a different roast" } });
        const refunded = await call(shop, "request_refund", { orderId: order.id, reason: "Wrong item: a dark roast arrived, not the single origin we ordered." });
        expect("solana: refund on-chain", refunded.status === "refunded" && !!refunded.refundTxRef, `${refunded.status} · ${tx(refunded.refundTxRef)}`);

        // A real Devnet transaction that is NOT a payment for this checkout (the refund: wrong memo, wrong recipient).
        if (refunded.refundTxRef) {
          const forged = await call(shop, "complete_checkout", {
            checkoutId: other.id,
            payment: { rail: "solana", txRef: refunded.refundTxRef, reference: other.id },
          });
          expect("solana: unrelated transaction rejected", forged.status !== "paid" && /memo|amount|received/i.test(forged.error ?? ""), forged.error ?? "");
        }
      }
    }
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
