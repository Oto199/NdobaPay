// Agent activity feed + "run the agent" for the owner dashboard (B3/B4).
// The agent posts each step here; every step is also written to the audit log (actor "agent").
// The dashboard can start the agent (one run at a time) with the default or a free-text trigger.

import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { newId, nowIso } from "../../packages/shared/http.js";
import { GuardError, audit } from "./service.js";

export const AgentEventInput = z.object({
  runId: z.string().max(64),
  kind: z.enum(["start", "thought", "tool_call", "tool_result", "summary", "error", "end"]),
  text: z.string().max(4000),
  tool: z.string().max(64).optional(),
});
export type AgentEvent = z.infer<typeof AgentEventInput> & { seq: number; ts: string };

const feed: AgentEvent[] = [];
let seq = 0;

export function addAgentEvent(input: z.infer<typeof AgentEventInput>): AgentEvent {
  const e: AgentEvent = { ...input, seq: ++seq, ts: nowIso() };
  feed.push(e);
  if (feed.length > 500) feed.shift();
  // Results are long and already visible through the Guard's own events; keep the audit to the agent's actions.
  if (e.kind !== "tool_result") audit.append("agent", `agent.${e.kind}`, { runId: e.runId, tool: e.tool, text: e.text.slice(0, 500) });
  return e;
}

export const listAgentEvents = (since = 0) => feed.filter((e) => e.seq > since);

// ---- Runs started from the dashboard ----
type Run = { runId: string; prompt: string; status: "running" | "finished" | "failed"; startedAt: string; endedAt?: string };
let current: { run: Run; child: ChildProcess } | undefined;
let last: Run | undefined;

const agentScript = fileURLToPath(new URL("../agent/agent.ts", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

export function startAgentRun(prompt?: string): Run {
  if (current) throw new GuardError(409, `agent is already running (${current.run.runId})`);
  const text = (prompt ?? "").trim().slice(0, 500);
  const run: Run = { runId: newId("run"), prompt: text || "Buy what the purchase rules say is due now.", status: "running", startedAt: nowIso() };
  const child = spawn(process.execPath, ["--import", "tsx", agentScript, ...(text ? [text] : [])], {
    cwd: repoRoot,
    env: { ...process.env, AGENT_RUN_ID: run.runId },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (d) => process.stdout.write(`[agent] ${d}`));
  child.stderr?.on("data", (d) => process.stderr.write(`[agent] ${d}`));
  child.on("exit", (code) => {
    run.status = code === 0 ? "finished" : "failed";
    run.endedAt = nowIso();
    if (code !== 0) addAgentEvent({ runId: run.runId, kind: "error", text: `agent exited with code ${code} (see guard terminal)` });
    last = run;
    current = undefined;
  });
  // A stuck run (e.g. LLM API hanging) must not block the dashboard forever.
  const killer = setTimeout(() => {
    addAgentEvent({ runId: run.runId, kind: "error", text: "agent run timed out after 5 minutes and was stopped" });
    child.kill();
  }, 5 * 60_000);
  child.on("exit", () => clearTimeout(killer));
  current = { run, child };
  audit.append("owner", "agent.run_requested", { runId: run.runId, prompt: run.prompt });
  return run;
}

export const agentStatus = () => ({ running: current?.run ?? null, last: last ?? null });
