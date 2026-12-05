// Guard service: owner REST API (dashboard), agent MCP endpoint (/mcp), dashboard static files.

import express from "express";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { config } from "../../packages/shared/config.js";
import { http } from "../../packages/shared/http.js";
import { mountMcp } from "../../packages/shared/mcpHttp.js";
import { Category, Mandate } from "../../packages/shared/types.js";
import { buildGuardMcp } from "./mcp.js";
import { AgentEventInput, addAgentEvent, agentStatus, listAgentEvents, startAgentRun } from "./agentRunner.js";
import {
  GuardError,
  audit,
  ensureDefaultMandate,
  getMandate,
  getPayment,
  ownerSummary,
  resetCircuit,
  resetDemo,
  resolveApproval,
  setInventory,
  setMandate,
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
app.post("/api/mandate", route((req) => setMandate(Mandate.omit({ id: true }).parse(req.body))));
app.post(
  "/api/inventory/:category",
  route((req) => setInventory(Category.parse(req.params.category), z.object({ current: z.number().nonnegative() }).parse(req.body).current)),
);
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
