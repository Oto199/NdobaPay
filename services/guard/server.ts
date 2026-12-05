// Guard service: owner REST API (dashboard), agent MCP endpoint (/mcp), dashboard static files.

import express from "express";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { config } from "../../packages/shared/config.js";
import { http } from "../../packages/shared/http.js";
import { mountMcp } from "../../packages/shared/mcpHttp.js";
import { Mandate, PurchaseRuleInput } from "../../packages/shared/types.js";
import { buildGuardMcp } from "./mcp.js";
import { AgentEventInput, addAgentEvent, agentStatus, listAgentEvents, startAgentRun } from "./agentRunner.js";
import {
  GuardError,
  audit,
  createRule,
  deleteRule,
  ensureDefaultMandate,
  getAutopilot,
  getMandate,
  dueRules,
  resolveLink,
  getPayment,
  makeDueNow,
  ownerSummary,
  resetCircuit,
  resetDemo,
  resolveApproval,
  rules,
  ruleView,
  setAutopilot,
  setMandate,
  updateRule,
} from "./service.js";

const app = express();
app.use(express.json());

const route = (fn: (req: express.Request) => unknown) => async (req: express.Request, res: express.Response) => {
  try {
    res.json(await fn(req));
  } catch (e) {
    if (e instanceof GuardError) res.status(e.status).json({ error: e.message });
    else if (e instanceof z.ZodError) res.status(400).json({ error: "invalid request", issues: e.issues });
    else {
      console.error(e);
      res.status(500).json({ error: (e as Error).message });
    }
  }
};

// ---- Owner API (used by the dashboard) ----
app.get("/api/state", route(() => ownerSummary()));
app.get("/api/mandate", route(() => getMandate()));
// Supplier directory for the mandate form (read from the supplier platform; payees are signed into the mandate).
app.get("/api/suppliers", route(() => http(`${config.merchantUrl}/api/suppliers`)));
app.get("/api/products", route(() => http(`${config.merchantUrl}/api/products`))); // names and links for the rule cards
app.post("/api/mandate", route((req) => setMandate(Mandate.omit({ id: true }).parse(req.body))));
// Purchase rules: what the agent may buy repeatedly (what, how much, how often, max price, from whom).
app.get("/api/rules", route(() => rules.map(ruleView)));
app.post("/api/rules", route((req) => createRule(PurchaseRuleInput.parse(req.body))));
app.put("/api/rules/:id", route((req) => updateRule(String(req.params.id), PurchaseRuleInput.partial().parse(req.body))));
app.get("/api/resolve-link", route((req) => resolveLink(String(req.query.url ?? ""))));
app.delete("/api/rules/:id", route((req) => deleteRule(String(req.params.id))));
app.post("/api/rules/:id/due-now", route((req) => makeDueNow(String(req.params.id))));
app.post("/api/autopilot", route((req) => setAutopilot(z.object({ on: z.boolean() }).parse(req.body).on)));
app.get("/api/payments/:id", route((req) => getPayment(String(req.params.id))));
app.post("/api/payments/:id/approve", route((req) => resolveApproval(String(req.params.id), true, req.body?.note)));
app.post("/api/payments/:id/reject", route((req) => resolveApproval(String(req.params.id), false, req.body?.note)));
app.post("/api/circuit/reset", route(() => (resetCircuit(), { ok: true })));
app.post("/api/demo/reset", route(() => (resetDemo(), { ok: true }))); // DEMO ONLY
app.get("/api/audit", route((req) => audit.list(Number(req.query.since ?? 0))));
app.get("/api/audit/verify", route(() => ({ ...audit.verify(), head: audit.head() })));

// ---- Agent activity feed + run buttons (dashboard) ----
app.post("/api/agent/events", route((req) => addAgentEvent(AgentEventInput.parse(req.body))));
app.get("/api/agent/events", route((req) => listAgentEvents(Number(req.query.since ?? 0))));
app.get("/api/agent/status", route(() => agentStatus()));
app.post("/api/agent/run", route((req) => startAgentRun(z.object({ prompt: z.string().optional() }).parse(req.body ?? {}).prompt)));

// ---- Autopilot: when a rule comes due, start the agent once for that cycle (the Guard still checks every payment). ----
const DUE_PROMPT = "Buy what the purchase rules say is due now.";
const started = new Set<string>();
setInterval(() => {
  if (!getAutopilot() || agentStatus().running) return;
  const fresh = dueRules().map((r) => `${r.id}@${r.nextDueAt}`).filter((k) => !started.has(k));
  if (!fresh.length) return;
  fresh.forEach((k) => started.add(k));
  try {
    startAgentRun(DUE_PROMPT);
    audit.append("guard", "autopilot.started_agent", { rules: fresh });
  } catch (e) {
    console.warn("[guard] autopilot could not start the agent:", (e as Error).message);
  }
}, 10_000).unref();

// ---- Agent channel ----
mountMcp(app, "/mcp", buildGuardMcp);

// ---- Owner dashboard (apps/dashboard) ----
// The React owner app (apps/web, built by `npm run build:web`); the plain-HTML dashboard stays as a fallback.
const webDist = fileURLToPath(new URL("../../apps/web/dist", import.meta.url));
if (existsSync(webDist)) app.use("/", express.static(webDist));
app.use("/", express.static(fileURLToPath(new URL("../../apps/dashboard", import.meta.url))));

app.listen(config.guardPort, async () => {
  console.log(`[guard] owner dashboard + API on :${config.guardPort}, agent MCP at /mcp`);
  for (let i = 0; i < 20; i++) {
    try {
      await ensureDefaultMandate();
      console.log(`[guard] mandate ready: ${getMandate()?.mandate.id}`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  console.warn("[guard] could not create the default mandate (is the merchant service running?)");
});
