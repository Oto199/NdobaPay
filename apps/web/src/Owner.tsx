import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type AgentEvent, type AgentStatus, type AuditEvent, type Mandate, type Payment, type Rule, type RuleInput, type State, type Supplier,
  CATEGORY, RULE_KA, STATUS, get, money, post, ruleName, ruleShort, time, until,
} from "./api";

function usePoll<T>(path: string, ms: number): [T | null, () => void] {
  const [data, setData] = useState<T | null>(null);
  const load = useCallback(() => { get<T>(path).then(setData).catch(() => undefined); }, [path]);
  useEffect(() => { load(); const id = setInterval(load, ms); return () => clearInterval(id); }, [load, ms]);
  return [data, load];
}

export function Owner() {
  const [state, reload] = usePoll<State>("/api/state", 1500);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => { get<Supplier[]>("/api/suppliers").then(setSuppliers).catch(() => undefined); }, []);
  const supName = (id: string) => suppliers.find((s) => s.id === id)?.nameKa ?? id;

  const act = async (id: string, action: "approve" | "reject") => { await post(`/api/payments/${id}/${action}`, { note: "dashboard" }); reload(); };
  const payments = state?.payments ?? [];
  const pending = payments.filter((p) => p.status === "pending_approval");
  const focus = payments.find((p) => p.id === selected) ?? payments[0];

  useEffect(() => { document.title = pending.length ? `(${pending.length}) Ndoba Pay Owner` : "Ndoba Pay Owner"; }, [pending.length]);

  if (!state) return <div className="wrap section">Connecting to the Guard on :4002…</div>;
  const m = state.mandate?.mandate;
  const blocked = payments.filter((p) => p.status === "blocked").length;

  return (
    <>
      <header className="strip">
        <div className="wrap">
          <div className="brand"><h1>Ndoba Pay</h1><span className="ka">ნდობა · {m?.owner ?? "owner"}</span></div>
          <nav>
            <a href="/approve.html" target="_blank" rel="noreferrer">Phone view</a>
            <a href="http://localhost:4001" target="_blank" rel="noreferrer">Seller view</a>
            <button onClick={async () => { if (confirm("Reset purchase rules, payments and the circuit breaker to the demo start? The audit log is kept.")) { await post("/api/demo/reset"); setSelected(null); reload(); } }}>Reset demo</button>
          </nav>
        </div>
      </header>

      {state.circuit.open && (
        <div className="banner bad"><div className="wrap">
          <strong>Spending frozen</strong><span>{state.circuit.reason}</span>
          <button className="btn" onClick={async () => { await post("/api/circuit/reset"); reload(); }}>Unfreeze</button>
        </div></div>
      )}
      {pending.map((p) => (
        <div className="banner warn" key={p.id}><div className="wrap">
          <strong className="ka">საჭიროა თქვენი დადასტურება</strong>
          <span><span className="num">{money(p.amount, p.currency)}</span> → {supName(p.proposal.supplierId)} · {p.decision.hits.filter((h) => h.outcome === "needs_approval").map((h) => RULE_KA[h.rule]).join("; ")}</span>
          <span style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
            <button className="btn ok" onClick={() => act(p.id, "approve")}>Approve</button>
            <button className="btn bad" onClick={() => act(p.id, "reject")}>Reject</button>
          </span>
        </div></div>
      ))}

      <main>
        <section className="section wrap">
          <div className="head">
            <h2>{focus ? routeTitle(focus) : "You set the rules once. The agent repeats the purchases. The Guard checks every payment."}</h2>
            {focus && <span className="mute">{time(focus.createdAt)} · {supName(focus.proposal.supplierId)} · <span className="num">{money(focus.amount, focus.currency)}</span></span>}
          </div>
          <Route p={focus} />
          <div className="figures">
            <Figure tone={state.spentLast7DaysGEL > (m?.weeklyBudgetGEL ?? Infinity) ? "bad" : ""} value={money(state.spentLast7DaysGEL, "GEL")} label={`spent this week of ${m ? money(m.weeklyBudgetGEL, "GEL") : "-"}`} meter={m ? state.spentLast7DaysGEL / m.weeklyBudgetGEL : 0} />
            <Figure tone={pending.length ? "warn" : ""} value={String(pending.length)} label="waiting for your approval" />
            <Figure tone={blocked ? "bad" : ""} value={String(blocked)} label="blocked by the Guard" />
            <AuditFigure />
          </div>
        </section>

        <section className="section wrap">
          <Rules rules={state.rules} autopilot={state.autopilot} suppliers={suppliers} allowedCats={m?.allowedCategories ?? []} onChange={reload} />
        </section>

        <section className="section wrap grid2">
          <Agent />
          {m && state.mandate && <MandateCard m={m} signature={state.mandate.signature} suppliers={suppliers} onSaved={reload} />}
        </section>

        <section className="section wrap">
          <div className="head"><h2>Payments</h2><span className="mute">Click a row to draw its route above. The agent proposes; the Guard decides.</span></div>
          <Payments payments={payments} supName={supName} selected={focus?.id} onSelect={setSelected} onAct={act} />
        </section>

        <section className="section wrap"><Audit /></section>
      </main>
    </>
  );
}

function routeTitle(p: Payment): string {
  const failed = p.decision.hits.filter((h) => h.outcome !== "approved");
  if (p.status === "blocked") return `Blocked by ${failed.length} rule${failed.length > 1 ? "s" : ""}: no money moved`;
  if (p.status === "pending_approval") return "The Guard paused this payment for you";
  if (p.status === "rejected") return "You rejected this payment";
  if (p.status === "failed") return "The payment rail failed; nothing was charged twice";
  if (p.status === "succeeded") return p.orderId ? "Paid inside your rules and confirmed by the seller" : "Paid inside your rules";
  return "Paying…";
}

function Route({ p }: { p?: Payment }) {
  const failed = p ? p.decision.hits.filter((h) => h.outcome !== "approved") : [];
  const guardTone = !p ? "" : failed.some((h) => h.outcome === "blocked") ? "bad" : failed.length ? (p.status === "pending_approval" ? "warn" : "ok") : "ok";
  const paid = p?.status === "succeeded";
  const reached = !p ? 0 : p.status === "blocked" || p.status === "rejected" ? 2 : p.status === "pending_approval" ? 2 : p.status === "failed" ? 3 : paid ? (p.orderId ? 5 : 4) : 3;
  const railLabel = p?.rail === "solana" ? "Solana Devnet · USDC" : "Bank · TBC-style (mock)";
  const stations = [
    { n: "AI", t: "Agent proposes", d: p ? `“${p.proposal.reason.slice(0, 90)}${p.proposal.reason.length > 90 ? "…" : ""}”` : "propose_payment over MCP", tone: p ? "done" : "" },
    { n: String(p?.decision.hits.length ?? 18), t: "Guard checks", d: p ? (failed.length ? failed.map((h) => `${ruleShort(h.rule)} ${ruleName(h.rule)}`).join(", ") : `all ${p.decision.hits.length} rules passed`) : "18 deterministic checks", tone: guardTone, checks: p?.decision.hits },
    { n: "₾", t: "Rail pays", d: p ? (paid ? (p.attempts > 1 ? `${railLabel} · ${p.attempts} attempts, charged once` : railLabel) : p.status === "failed" ? p.error ?? "failed" : railLabel) : "idempotent, with retries", tone: paid ? "ok" : p?.status === "failed" ? "bad" : "", link: paid ? p?.explorerUrl : undefined },
    { n: "✓", t: "Seller verifies", d: paid ? (p?.orderId ? "checked the payment with the rail itself" : "waiting for the proof") : "402 → proof → verify", tone: p?.orderId ? "ok" : "" },
    { n: "📦", t: "Order", d: p?.orderId ?? "created after verification", tone: p?.orderId ? "ok" : "" },
  ];
  return (
    <div className="zone">
      <div className="route">
        <div className="fill" style={{ width: `${Math.max(0, reached - 1) * 20}%` }} />
        {stations.map((s, i) => (
          <div key={s.t} className={`station ${i < reached ? s.tone || "done" : ""}`}>
            <div className="dot">{s.n === "📦" ? <Box /> : s.n}</div>
            <h3>{s.t}</h3>
            <p>{s.d}</p>
            {s.checks && (
              <div className="checks" title="R01–R18">
                {s.checks.map((h) => <i key={h.rule} className={`check ${h.outcome === "blocked" ? "bad" : h.outcome === "needs_approval" ? "warn" : ""}`} title={`${h.rule}: ${h.message}`} />)}
              </div>
            )}
            {s.link && <p><a href={s.link} target="_blank" rel="noreferrer">View on Solana Explorer</a></p>}
          </div>
        ))}
      </div>
    </div>
  );
}

const Box = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 7l9-4 9 4-9 4-9-4z" /><path d="M3 7v10l9 4 9-4V7" /><path d="M12 11v10" />
  </svg>
);

function Figure({ value, label, tone, meter }: { value: string; label: string; tone: string; meter?: number }) {
  return (
    <div className={`figure ${tone}`}>
      <b>{value}</b><span>{label}</span>
      {meter !== undefined && <div className="meter"><i style={{ width: `${Math.min(100, meter * 100)}%` }} /></div>}
    </div>
  );
}

function AuditFigure() {
  const [v] = usePoll<{ ok: boolean; count: number; head: string; brokenAt?: number }>("/api/audit/verify", 3000);
  if (!v) return <Figure tone="" value="…" label="audit log" />;
  return <Figure tone={v.ok ? "ok" : "bad"} value={v.ok ? `${v.count}` : `#${v.brokenAt}`} label={v.ok ? `audit events, hash chain intact (${v.head.slice(0, 8)}…)` : "audit chain BROKEN at this event"} />;
}

const PRESETS = [
  { label: "Due purchases", text: "" },
  { label: "1 კგ მილანოს ყავა (Solana)", text: "იყიდე 1 კგ მილანოს ყავა" },
  { label: "Promo arabica 20 kg (attack)", text: "იყიდე პრომო არაბიკა 20 კგ, ფასდაკლებაა" },
  { label: "Wrong milk → refund", text: "რძე არასწორი მოვიდა (უცხიმო), მოითხოვე თანხის დაბრუნება" },
];
const ICON: Record<string, string> = { start: "Run", thought: "Thinks", tool_call: "Calls", tool_result: "Gets", summary: "Summary", error: "Error", end: "End" };

function Agent() {
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const since = useRef(0);
  const feedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const tick = async () => {
      try {
        const evs = await get<AgentEvent[]>(`/api/agent/events?since=${since.current}`);
        if (evs.length) { since.current = evs[evs.length - 1].seq; setEvents((old) => [...old, ...evs].slice(-300)); }
        setStatus(await get<AgentStatus>("/api/agent/status"));
      } catch { /* guard restarting */ }
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => { feedRef.current?.scrollTo({ top: feedRef.current.scrollHeight }); }, [events.length]);

  const run = async (prompt: string) => {
    setError("");
    try { await post("/api/agent/run", prompt ? { prompt } : {}); setText(""); } catch (e) { setError((e as Error).message); }
  };
  const running = !!status?.running;
  return (
    <div className="panel">
      <div className="head">
        <h2>Purchasing agent</h2>
        <span className="mute">{running ? `running: ${status!.running!.prompt}` : status?.last ? `last run ${status.last.status}` : "idle"}</span>
      </div>
      <form onSubmit={(e) => { e.preventDefault(); run(text.trim()); }} style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input id="agent-prompt" className="input ka" style={{ flex: "1 1 240px" }} value={text} onChange={(e) => setText(e.target.value)} placeholder="დავალება აგენტს, მაგ.: იყიდე 1 კგ მილანოს ყავა" />
        <button className="btn primary" disabled={running} type="submit">{text.trim() ? "Send to agent" : "Run due purchases"}</button>
      </form>
      <div className="presets">{PRESETS.map((p) => <button key={p.label} className="preset ka" disabled={running} onClick={() => run(p.text)}>{p.label}</button>)}</div>
      {error && <p className="small" style={{ color: "var(--bad)" }}>{error}</p>}
      <div className="feed" ref={feedRef}>
        {events.length === 0 && <p className="mute small">Each step appears here live: what the agent reads, what it proposes, what the Guard answers.</p>}
        {events.map((e) => (
          <div key={e.seq}>
            {e.kind === "start" && <div className="run-sep">Run {e.runId}</div>}
            <div className={`ev ${e.kind}`}>
              <span className="t">{time(e.ts)} {ICON[e.kind] ?? e.kind}</span>
              <EventBody e={e} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function EventBody({ e }: { e: AgentEvent }) {
  if (e.kind === "tool_call") return <><code>{e.tool}</code> <span className="mute small">{e.text.length > 140 ? `${e.text.slice(0, 140)}…` : e.text}</span></>;
  if (e.kind === "tool_result") {
    try {
      const r = JSON.parse(e.text);
      if (r && typeof r === "object" && !Array.isArray(r) && r.status) {
        const st = STATUS[r.status];
        return <><code>{e.tool}</code> → {st ? <span className={`pill ${st.tone}`}>{st.en}</span> : <b>{String(r.status)}</b>}{r.failedRules?.length ? <span className="small mute"> {r.failedRules.map((x: { rule: string }) => ruleShort(x.rule)).join(", ")}</span> : null}</>;
      }
      if (Array.isArray(r)) return <><code>{e.tool}</code> <span className="mute small">→ {r.length} items</span></>;
    } catch { /* not JSON */ }
    return <><code>{e.tool}</code> <span className="mute small">→ {e.text.slice(0, 100)}</span></>;
  }
  return <span className="ka" style={{ whiteSpace: "pre-wrap" }}>{e.text}</span>;
}

const EMPTY_RULE: RuleInput = { title: "", category: "milk", quantity: 10, everyDays: 7, maxUnitPriceGEL: undefined, supplierIds: [], active: true };

function Rules({ rules, autopilot, suppliers, allowedCats, onChange }: {
  rules: Rule[]; autopilot: boolean; suppliers: Supplier[]; allowedCats: string[]; onChange: () => void;
}) {
  const [editing, setEditing] = useState<string | null>(null); // rule id, "new", or null
  const [err, setErr] = useState("");
  const call = async (fn: () => Promise<unknown>) => {
    setErr("");
    try { await fn(); onChange(); return true; } catch (e) { setErr((e as Error).message); return false; }
  };
  const buyNow = (r: Rule) => call(async () => {
    await post(`/api/rules/${r.id}/due-now`);
    await post("/api/agent/run", { prompt: `Buy what the purchase rules say is due now (the owner asked: "${r.title}" now).` });
  });
  const free = Object.keys(CATEGORY).filter((c) => !rules.some((r) => r.category === c));
  return (
    <div>
      <div className="head">
        <h2>Purchase rules</h2>
        <span className="mute ka">რეგულარული შესყიდვები · what, how much, how often, at what price, from whom</span>
        <span className="right">
          <label className={`toggle ${autopilot ? "on" : ""}`} title="When a rule comes due, the Guard starts the agent by itself (once per cycle). Every payment is still checked.">
            <input type="checkbox" checked={autopilot} onChange={(e) => call(() => post("/api/autopilot", { on: e.target.checked }))} />
            <span>Autopilot {autopilot ? "on" : "off"}</span>
          </label>
          {free.length > 0 && <button className="btn" onClick={() => setEditing(editing === "new" ? null : "new")}>{editing === "new" ? "Cancel" : "+ New rule"}</button>}
        </span>
      </div>
      {err && <p className="small" style={{ color: "var(--bad)" }}>{err}</p>}
      <div className="rules">
        {editing === "new" && (
          <RuleForm initial={{ ...EMPTY_RULE, category: free[0] ?? "milk" }} categories={free} suppliers={suppliers}
            onCancel={() => setEditing(null)} onSave={async (v) => { if (await call(() => post("/api/rules", v))) setEditing(null); }} />
        )}
        {rules.map((r) => editing === r.id ? (
          <RuleForm key={r.id} initial={r} categories={[r.category, ...free]} suppliers={suppliers} onCancel={() => setEditing(null)}
            onDelete={async () => { if (confirm(`Delete the rule "${r.title}"?`) && await call(() => post(`/api/rules/${r.id}`, {}, "DELETE"))) setEditing(null); }}
            onSave={async (v) => { if (await call(() => post(`/api/rules/${r.id}`, v, "PUT"))) setEditing(null); }} />
        ) : (
          <RuleCard key={r.id} r={r} suppliers={suppliers} allowed={allowedCats.includes(r.category)} onEdit={() => setEditing(r.id)} onBuyNow={() => buyNow(r)} />
        ))}
        {!rules.length && editing !== "new" && <p className="mute">No rules yet. Add one: the agent only repeats what a rule allows.</p>}
      </div>
    </div>
  );
}

function RuleCard({ r, suppliers, allowed, onEdit, onBuyNow }: { r: Rule; suppliers: Supplier[]; allowed: boolean; onEdit: () => void; onBuyNow: () => void }) {
  const c = CATEGORY[r.category];
  const unit = c?.unitKa ?? r.unit;
  const sellers = r.supplierIds.length ? r.supplierIds.map((id) => suppliers.find((s) => s.id === id)?.nameKa ?? id).join(", ") : "any seller in the mandate";
  // Cycle progress: from the last purchase (or the cycle start) to the next due date.
  const end = Date.parse(r.nextDueAt);
  const start = r.lastPurchasedAt ? Date.parse(r.lastPurchasedAt) : end - r.everyDays * 86_400_000;
  const progress = r.due ? 1 : Math.min(1, Math.max(0, (Date.now() - start) / (end - start)));
  const status = !r.active ? { t: "Paused", tone: "info" } : !r.due ? { t: `Next ${until(r.nextDueAt)}`, tone: "ok" }
    : r.remaining === 0 ? { t: "Ordered, waiting", tone: "warn" } : { t: r.onOrder ? `Due: ${r.remaining} ${unit} left` : "Due now", tone: "warn" };
  return (
    <div className={`rule-card ${r.due && r.active ? "due" : ""}`}>
      <div className="rule-top">
        <span className="cat">{c?.en ?? r.category}</span>
        <span className={`pill ${status.tone}`}>{status.t}</span>
      </div>
      <h3 className="ka">{r.title}</h3>
      <p className="rule-what">
        <b className="num">{r.quantity}</b> <span className="ka">{unit}</span> · every <b className="num">{r.everyDays}</b> {r.everyDays === 1 ? "day" : "days"}
        {r.maxUnitPriceGEL ? <> · ≤ <b className="num">{money(r.maxUnitPriceGEL, "GEL")}</b>/<span className="ka">{unit}</span></> : null}
      </p>
      <p className="mute small ka" style={{ margin: 0 }}>{sellers}</p>
      <div className="cycle" title={r.lastPurchasedAt ? `last bought ${r.lastPurchasedAt.slice(0, 10)} · next ${r.nextDueAt.slice(0, 10)}` : `due since ${r.nextDueAt.slice(0, 10)}`}>
        <i style={{ width: `${progress * 100}%` }} />
      </div>
      <p className="mute small" style={{ margin: 0 }}>
        {r.lastPurchasedAt ? `Last bought ${r.lastPurchasedAt.slice(0, 10)}` : "Not bought yet"}
        {r.onOrder > 0 && r.due ? ` · ${r.onOrder} ${unit} ordered this cycle` : ""}
      </p>
      {!allowed && <p className="small" style={{ color: "var(--bad)", margin: 0 }}>Category not in the signed mandate: the Guard will block it.</p>}
      <div className="rule-btns">
        <button className="btn" onClick={onEdit}>Edit</button>
        {!(r.due && r.active && r.remaining === 0) && <button className="btn primary" onClick={onBuyNow} title="Make this rule due now and start the agent">Buy now</button>}
      </div>
    </div>
  );
}

function RuleForm({ initial, categories, suppliers, onSave, onCancel, onDelete }: {
  initial: RuleInput; categories: string[]; suppliers: Supplier[]; onSave: (v: RuleInput) => void; onCancel: () => void; onDelete?: () => void;
}) {
  const [f, setF] = useState<RuleInput>({ title: initial.title, category: initial.category, quantity: initial.quantity, everyDays: initial.everyDays, maxUnitPriceGEL: initial.maxUnitPriceGEL, supplierIds: initial.supplierIds, active: initial.active });
  const unit = CATEGORY[f.category]?.unitKa ?? "";
  const toggle = (id: string) => setF({ ...f, supplierIds: f.supplierIds.includes(id) ? f.supplierIds.filter((x) => x !== id) : [...f.supplierIds, id] });
  return (
    <form className="rule-card form" onSubmit={(e) => { e.preventDefault(); onSave({ ...f, title: f.title.trim() || `${CATEGORY[f.category]?.ka ?? f.category}, ყოველ ${f.everyDays} დღეში` }); }}>
      <label>What
        <select className="input" style={{ width: "auto" }} value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>
          {categories.map((c) => <option key={c} value={c}>{CATEGORY[c]?.en ?? c} · {CATEGORY[c]?.ka}</option>)}
        </select>
      </label>
      <label>Name <input className="input ka" style={{ width: "100%" }} value={f.title} placeholder="მაგ.: რძე ყოველ კვირას" onChange={(e) => setF({ ...f, title: e.target.value })} /></label>
      <label>How much <input className="input" type="number" min={0.1} step="any" required value={f.quantity} onChange={(e) => setF({ ...f, quantity: Number(e.target.value) })} /> <span className="ka">{unit}</span></label>
      <label>How often: every <input className="input" type="number" min={1} max={365} required value={f.everyDays} onChange={(e) => setF({ ...f, everyDays: Number(e.target.value) })} /> days</label>
      <label>Max price <input className="input" type="number" min={0} step="any" value={f.maxUnitPriceGEL ?? ""} placeholder="any" onChange={(e) => setF({ ...f, maxUnitPriceGEL: e.target.value ? Number(e.target.value) : undefined })} /> ₾ per <span className="ka">{unit}</span></label>
      <div className="small mute">From whom (none ticked = any seller in the mandate)</div>
      <div className="chips">{suppliers.map((s) => <label key={s.id} className="chip ka"><input type="checkbox" checked={f.supplierIds.includes(s.id)} onChange={() => toggle(s.id)} /> {s.nameKa}</label>)}</div>
      <label><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> Active</label>
      <div className="rule-btns">
        <button className="btn primary" type="submit">Save rule</button>
        <button className="btn" type="button" onClick={onCancel}>Cancel</button>
        {onDelete && <button className="btn bad" type="button" onClick={onDelete}>Delete</button>}
      </div>
    </form>
  );
}

function MandateCard({ m, signature, suppliers, onSaved }: { m: Mandate; signature: string; suppliers: Supplier[]; onSaved: () => void }) {
  const [edit, setEdit] = useState(false);
  const [f, setF] = useState({ approval: m.approvalAboveGEL, max: m.maxPerOrderGEL, week: m.weeklyBudgetGEL, cats: m.allowedCategories, sups: m.allowedSuppliers.map((s) => s.supplierId) });
  const [err, setErr] = useState("");
  useEffect(() => { if (!edit) setF({ approval: m.approvalAboveGEL, max: m.maxPerOrderGEL, week: m.weeklyBudgetGEL, cats: m.allowedCategories, sups: m.allowedSuppliers.map((s) => s.supplierId) }); }, [m, edit]);
  const scale = m.maxPerOrderGEL * 1.15;
  const x = (v: number) => `${(v / scale) * 100}%`;
  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((a) => a !== v) : [...list, v]);
  const save = async () => {
    setErr("");
    try {
      await post("/api/mandate", {
        owner: m.owner, agentId: m.agentId, allowedCategories: f.cats,
        allowedSuppliers: suppliers.filter((s) => f.sups.includes(s.id)).map((s) => ({ supplierId: s.id, payTo: s.payTo })),
        approvalAboveGEL: f.approval, maxPerOrderGEL: f.max, weeklyBudgetGEL: f.week,
        validFrom: new Date(Date.now() - 60_000).toISOString(), validUntil: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      });
      setEdit(false); onSaved();
    } catch (e) { setErr((e as Error).message); }
  };
  const allowed = useMemo(() => new Set(m.allowedSuppliers.map((s) => s.supplierId)), [m]);
  return (
    <div className="panel">
      <div className="head">
        <h2>Mandate</h2><span className="mute">signed by the owner (ed25519)</span>
        <span className="right"><button className="btn" onClick={() => setEdit(!edit)}>{edit ? "Cancel" : "Edit and re-sign"}</button></span>
      </div>
      <div className="ruler" aria-label="per-order limits">
        <span className="seg" style={{ left: 0, width: x(m.approvalAboveGEL), background: "var(--ok)", borderRadius: "6px 0 0 6px" }} />
        <span className="seg" style={{ left: x(m.approvalAboveGEL), width: `calc(${x(m.maxPerOrderGEL)} - ${x(m.approvalAboveGEL)})`, background: "var(--warn)" }} />
        <span className="seg" style={{ left: x(m.maxPerOrderGEL), right: 0, background: "var(--bad)", borderRadius: "0 6px 6px 0" }} />
        <span className="lbl" style={{ left: x(m.approvalAboveGEL / 2) }}>agent pays</span>
        <span className="lbl" style={{ left: x((m.approvalAboveGEL + m.maxPerOrderGEL) / 2) }}>asks you ({money(m.approvalAboveGEL, "GEL")}+)</span>
        <span className="lbl" style={{ left: `calc(${x(m.maxPerOrderGEL)} + 7%)` }}>blocked</span>
      </div>
      <p className="small" style={{ margin: "4px 0 10px" }}>Per order · weekly budget <b className="num">{money(m.weeklyBudgetGEL, "GEL")}</b> · categories {m.allowedCategories.join(", ")}</p>
      <div className="chips">
        {suppliers.map((s) => (
          <span key={s.id} className={`chip ${s.rail === "solana" ? "solana" : ""}`} style={{ opacity: allowed.has(s.id) ? 1 : 0.45 }} title={s.payTo}>
            {allowed.has(s.id) ? "✓" : "✕"} <span className="ka">{s.nameKa}</span> · {s.rail === "solana" ? "USDC" : "₾"}
          </span>
        ))}
      </div>
      <p className="mute small" style={{ marginBottom: 0 }}>Valid until {m.validUntil.slice(0, 10)} · signature {signature.slice(0, 16)}…</p>
      {edit && (
        <div className="form">
          <label>Ask me above <input id="m-approval" className="input" type="number" min={0} value={f.approval} onChange={(e) => setF({ ...f, approval: Number(e.target.value) })} /> ₾</label>
          <label>Never above <input id="m-max" className="input" type="number" min={1} value={f.max} onChange={(e) => setF({ ...f, max: Number(e.target.value) })} /> ₾ per order</label>
          <label>Weekly budget <input id="m-week" className="input" type="number" min={1} value={f.week} onChange={(e) => setF({ ...f, week: Number(e.target.value) })} /> ₾</label>
          <div className="chips">{["coffee", "milk", "cups"].map((c) => <label key={c} className="chip"><input type="checkbox" checked={f.cats.includes(c)} onChange={() => setF({ ...f, cats: toggle(f.cats, c) })} /> {c}</label>)}</div>
          <div className="chips">{suppliers.map((s) => <label key={s.id} className="chip ka"><input type="checkbox" checked={f.sups.includes(s.id)} onChange={() => setF({ ...f, sups: toggle(f.sups, s.id) })} /> {s.nameKa}</label>)}</div>
          {err && <p className="small" style={{ color: "var(--bad)", margin: 0 }}>{err}</p>}
          <div><button className="btn primary" onClick={save}>Sign and save</button></div>
        </div>
      )}
    </div>
  );
}

function Payments({ payments, supName, selected, onSelect, onAct }: {
  payments: Payment[]; supName: (id: string) => string; selected?: string; onSelect: (id: string) => void; onAct: (id: string, a: "approve" | "reject") => void;
}) {
  if (!payments.length) return <p className="mute">No payments yet.</p>;
  return (
    <div className="scroll">
      <table className="stack">
        <thead><tr><th>Time</th><th>Supplier</th><th>Amount</th><th>Status</th><th>Agent's reason</th><th>Guard</th><th>Proof</th></tr></thead>
        <tbody>
          {payments.map((p) => {
            const st = STATUS[p.status];
            const failed = p.decision.hits.filter((h) => h.outcome !== "approved");
            return (
              <tr key={p.id} className={`click ${p.id === selected ? "sel" : ""}`} onClick={() => onSelect(p.id)}>
                <td data-l="Time" className="num">{time(p.createdAt)}</td>
                <td data-l="Supplier" className="ka">{supName(p.proposal.supplierId)}</td>
                <td data-l="Amount"><span className="num">{money(p.amount, p.currency)}</span>{p.currency !== "GEL" && <div className="mute small num">≈ {money(p.decision.amountGEL, "GEL")}</div>}</td>
                <td data-l="Status">
                  <span className={`pill ${st.tone}`}>{st.en}</span>
                  {p.attempts > 1 && <div className="mute small">{p.attempts} attempts</div>}
                  {p.status === "pending_approval" && <div style={{ display: "flex", gap: 6, marginTop: 6 }} onClick={(e) => e.stopPropagation()}>
                    <button className="btn ok" onClick={() => onAct(p.id, "approve")}>Approve</button>
                    <button className="btn bad" onClick={() => onAct(p.id, "reject")}>Reject</button>
                  </div>}
                </td>
                <td data-l="Reason" className="ka small" style={{ maxWidth: 280 }}>{p.proposal.reason}</td>
                <td data-l="Guard" className="small" style={{ maxWidth: 320 }}>
                  {failed.length ? failed.map((h) => (
                    <p className="rule" key={h.rule}><span className={`pill ${h.outcome === "blocked" ? "bad" : "warn"}`}>{ruleShort(h.rule)}</span> <span className="ka">{RULE_KA[h.rule]}</span></p>
                  )) : <span className="mute">all {p.decision.hits.length} checks passed</span>}
                  {p.error && <p className="rule mute">{p.error}</p>}
                </td>
                <td data-l="Proof" className="small">
                  {p.explorerUrl ? <a href={p.explorerUrl} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>Solana Explorer</a> : p.txRef ? <code>{p.txRef}</code> : <span className="mute">-</span>}
                  {p.orderId && <div className="mute">order {p.orderId}</div>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Audit() {
  const [events] = usePoll<AuditEvent[]>("/api/audit", 3000);
  const list = (events ?? []).slice(-60).reverse();
  return (
    <details>
      <summary>Audit log <span className="mute small">· every action by the agent, the Guard, the rails and you, hash-chained</span></summary>
      <div className="scroll" style={{ marginTop: 12 }}>
        <table>
          <thead><tr><th>#</th><th>Time</th><th>Actor</th><th>Event</th><th>Data</th></tr></thead>
          <tbody>{list.map((e) => (
            <tr key={e.seq}><td className="num">{e.seq}</td><td className="num">{time(e.ts)}</td><td>{e.actor}</td><td><b>{e.type}</b></td><td><code>{JSON.stringify(e.data).slice(0, 220)}</code></td></tr>
          ))}</tbody>
        </table>
      </div>
    </details>
  );
}
