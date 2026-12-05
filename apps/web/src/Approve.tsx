import { useCallback, useEffect, useState } from "react";
import { type State, type Supplier, RULE_KA, STATUS, get, money, post } from "./api";

// Phone page for the owner: only what needs a decision, with big buttons.
export function Approve() {
  const [state, setState] = useState<State | null>(null);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [busy, setBusy] = useState("");
  const load = useCallback(() => { get<State>("/api/state").then(setState).catch(() => undefined); }, []);
  useEffect(() => { load(); get<Supplier[]>("/api/suppliers").then(setSuppliers).catch(() => undefined); const id = setInterval(load, 1500); return () => clearInterval(id); }, [load]);
  const name = (id: string) => suppliers.find((s) => s.id === id)?.nameKa ?? id;
  const act = async (id: string, a: "approve" | "reject") => { setBusy(id); try { await post(`/api/payments/${id}/${a}`, { note: "from phone" }); } finally { setBusy(""); load(); } };

  const pending = state?.payments.filter((p) => p.status === "pending_approval") ?? [];
  const recent = state?.payments.filter((p) => p.status !== "pending_approval").slice(0, 4) ?? [];
  useEffect(() => { document.title = pending.length ? `(${pending.length}) Ndoba Approve` : "Ndoba Approve"; }, [pending.length]);

  return (
    <>
      <header className="strip"><div className="wrap"><div className="brand"><h1>Ndoba Pay</h1><span className="ka">დადასტურება</span></div></div></header>
      <main className="phone">
        {!state && <p className="mute">იტვირთება…</p>}
        {state && pending.length === 0 && <div className="empty"><b className="ka">დასადასტურებელი არაფერია</b><span>The agent is working inside your mandate.</span></div>}
        {pending.map((p) => {
          const rules = p.decision.hits.filter((h) => h.outcome === "needs_approval");
          return (
            <div className="pcard" key={p.id}>
              <div className="mute small ka">აგენტი გთხოვთ დადასტურებას</div>
              <div className="amt num">{money(p.amount, p.currency)}</div>
              <div className="ka">{name(p.proposal.supplierId)}{p.currency !== "GEL" && <span className="mute"> · ≈ {money(p.decision.amountGEL, "GEL")}</span>}</div>
              <div className="why ka">{p.proposal.reason}</div>
              {rules.map((h) => <p key={h.rule} className="ka" style={{ margin: "4px 0", color: "var(--warn)" }}>{RULE_KA[h.rule]}<span className="mute small"> · {h.message}</span></p>)}
              <div className="btns">
                <button className="btn ok ka" disabled={busy === p.id} onClick={() => act(p.id, "approve")}>დადასტურება</button>
                <button className="btn bad ka" disabled={busy === p.id} onClick={() => act(p.id, "reject")}>უარყოფა</button>
              </div>
            </div>
          );
        })}
        {recent.length > 0 && <h3 style={{ margin: "22px 0 8px" }}>Recent</h3>}
        {recent.map((p) => (
          <p key={p.id} style={{ display: "flex", justifyContent: "space-between", gap: 10, margin: "6px 0" }}>
            <span className="ka">{name(p.proposal.supplierId)}</span>
            <span><span className="num">{money(p.amount, p.currency)}</span> <span className={`pill ${STATUS[p.status].tone}`}>{STATUS[p.status].en}</span></span>
          </p>
        ))}
      </main>
    </>
  );
}
