// AGENT PLUMBING SELF-TEST. Needs no API key and spends no money.
// A FAKE model (local HTTP server speaking the Messages API shape) replays a fixed conversation, so this checks
// the agent's code (MCP routing, tool loop, forced agentId, owner-approval wait, feed), NOT the real model's decisions.
//
// Run with services up:  npm run dev   (other terminal)  npm run agent:selftest
// Other provider adapters:  npm run agent:selftest -- deepseek

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { config } from "../packages/shared/config.js";
import { http } from "../packages/shared/http.js";

type Block = { type: string; [k: string]: unknown };
type ToolResult = { type: "tool_result"; content: string };
const tu = (id: string, name: string, input: unknown): Block => ({ type: "tool_use", id, name, input });
const json = (r: ToolResult[], i = 0) => JSON.parse(r[i].content);

// The scripted "model": milk inside the mandate, coffee above the approval threshold, then a summary.
const script: ((r: ToolResult[]) => Block[])[] = [
  () => [tu("t1", "get_due_purchases", {}), tu("t2", "get_mandate", {})],
  () => [tu("t3", "create_checkout", { supplierId: "sup_village_dairy", items: [{ productId: "p_milk_1l", quantity: 30 }] })],
  (r) => {
    const c = json(r);
    return [tu("t4", "propose_payment", { agentId: "someone-else", checkoutId: c.id, supplierId: c.supplierId, claimedAmount: c.total, claimedCurrency: c.currency, reason: "რძის კვირის წესი: 30 ბოთლი.", ruleId: "rule_milk" })];
  },
  (r) => { const p = json(r); return [tu("t5", "complete_checkout", { checkoutId: p.paymentProof.reference, payment: p.paymentProof })]; },
  () => [tu("t6", "create_checkout", { supplierId: "sup_tbilisi_roasters", items: [{ productId: "p_espresso_1kg", quantity: 6 }] })],
  (r) => {
    const c = json(r);
    return [tu("t7", "propose_payment", { checkoutId: c.id, supplierId: c.supplierId, claimedAmount: c.total, claimedCurrency: c.currency, reason: "ყავის წესი: 6 კგ.", ruleId: "rule_coffee" })];
  },
  (r) => [tu("t8", "wait_for_owner_decision", { paymentId: json(r).paymentId })],
  (r) => [{ type: "text", text: `SELFTEST summary: coffee ${json(r).status}` }],
];

const PROVIDER = process.argv[2] ?? "claude"; // claude | deepseek
let turn = 0;
let sawFallbacks = false;
let sawTools = false;
const fake = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const b = JSON.parse(body);
    sawFallbacks ||= b.fallbacks === "default";
    sawTools ||= Array.isArray(b.tools) && b.tools.length >= 10;
    res.setHeader("content-type", "application/json");
    if (PROVIDER === "deepseek") {
      // OpenAI-compatible shape: tool results are trailing role:"tool" messages.
      const results: ToolResult[] = [];
      for (let i = b.messages.length - 1; i >= 0 && b.messages[i].role === "tool"; i--)
        results.unshift({ type: "tool_result", content: b.messages[i].content });
      const content = (script[turn++] ?? (() => [{ type: "text", text: "done" }]))(results);
      const calls = content.filter((c) => c.type === "tool_use");
      res.end(JSON.stringify({
        id: `chatcmpl_fake_${turn}`, object: "chat.completion", model: "fake-selftest",
        choices: [{ index: 0, finish_reason: calls.length ? "tool_calls" : "stop", message: {
          role: "assistant",
          content: content.filter((c) => c.type === "text").map((c) => c.text).join("\n") || null,
          ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.input) } })) } : {}),
        } }],
      }));
      return;
    }
    const last = b.messages.at(-1);
    const results = (Array.isArray(last.content) ? last.content : []).filter((x: Block) => x.type === "tool_result");
    const content = (script[turn++] ?? (() => [{ type: "text", text: "done" }]))(results);
    res.end(JSON.stringify({
      id: `msg_fake_${turn}`, type: "message", role: "assistant", model: "fake-selftest", content,
      stop_reason: content.some((c) => c.type === "tool_use") ? "tool_use" : "end_turn",
      usage: { input_tokens: 0, output_tokens: 0 },
    }));
  });
});

const checks: [string, boolean][] = [];
const check = (name: string, ok: boolean) => (checks.push([name, ok]), console.log(`${ok ? "✅" : "❌"} ${name}`));

async function main() {
  await http(`${config.guardUrl}/api/demo/reset`, { body: {} });
  await new Promise<void>((r) => fake.listen(0, r));
  const port = (fake.address() as { port: number }).port;

  const agent = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../services/agent/agent.ts", import.meta.url))], {
    env: {
      ...process.env,
      LLM_PROVIDER: PROVIDER,
      LLM_API_KEY: "selftest",
      LLM_MODEL: "",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${port}`,
      AGENT_RUN_ID: "run_selftest",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  let out = "";
  agent.stdout.on("data", (d) => (out += d));

  // Act as the owner: approve the coffee payment once it is waiting.
  let approved = false;
  for (let i = 0; i < 40 && !approved; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const s = await http<{ payments: { id: string; status: string }[] }>(`${config.guardUrl}/api/state`);
    const p = s.payments.find((x) => x.status === "pending_approval");
    if (p) approved = !!(await http(`${config.guardUrl}/api/payments/${p.id}/approve`, { body: { note: "selftest" } }));
  }
  const code = await new Promise<number | null>((r) => agent.on("exit", r));

  const s = await http<{ payments: { status: string; amount: number; proposal: { agentId: string } }[] }>(`${config.guardUrl}/api/state`);
  const feed = await http<{ runId: string; kind: string }[]>(`${config.guardUrl}/api/agent/events`);
  check("agent exited cleanly", code === 0);
  check("all MCP tools offered to the model", sawTools);
  if (PROVIDER === "claude") check("request carried server-side fallbacks", sawFallbacks);
  check("milk paid automatically (117 GEL)", s.payments.some((p) => p.status === "succeeded" && p.amount === 117));
  check("coffee waited for the owner, then paid (348 GEL)", approved && s.payments.some((p) => p.status === "succeeded" && p.amount === 348));
  check("agentId forced to ndoba-agent-1", s.payments.every((p) => p.proposal.agentId === "ndoba-agent-1"));
  check("final summary printed", out.includes("SELFTEST summary: coffee succeeded"));
  check("steps posted to the dashboard feed", feed.filter((e) => e.runId === "run_selftest").length >= 10);

  await http(`${config.guardUrl}/api/demo/reset`, { body: {} });
  fake.close();
  const failed = checks.filter(([, ok]) => !ok).length;
  console.log(`\n${checks.length - failed}/${checks.length} agent plumbing checks passed for ${PROVIDER} (fake model, not the real LLM)`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
