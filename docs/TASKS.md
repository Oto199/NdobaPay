# Work split: two Claude accounts (+ humans)

The foundation is done and tested: shared contract, mock suppliers with MCP checkout, the Guard
(17 policy rules), the mock bank, the owner dashboard, the audit log, and an end-to-end test (8/8).
Now two workstreams run **in parallel**, each in its own folders, so you don't get merge conflicts.

```
            Claude A: "Money & Suppliers"            Claude B: "Agent & Owner"
            ─────────────────────────────            ─────────────────────────
 owns:      services/guard/rails/*                   services/agent/*            (new)
            services/merchant/rails.ts               services/guard/policy.ts, injection.ts,
            services/merchant/data.ts                  service.ts, mcp.ts, server.ts
            services/bank-mock/*                     apps/dashboard/*
            scripts/solana-*.ts (new)                services/merchant/server.ts (supplier page only)
 shared:    packages/shared/*  ← change only by the rules below
```

## Status (updated 5 Dec)
**`main` now contains `a/solana-rail` (A1–A4: Solana pay, on-chain verify, refund, scenario) and `b/agent`; typecheck, 14 tests and all scenarios pass (Solana scenario runs where `keys/` exist).**
Pull `main` into your branch before continuing (`git pull origin main`).

| Done | What |
|---|---|
| B1, B2 | `npm run agent`: LLM tool-calling agent over both MCP servers (Claude default, Gemini optional), all 4 statuses handled. **Not yet run with a real key** (B7). |
| B3, B4 | Dashboard: "Check stock & restock" button + free-text order box; live agent activity feed (`/api/agent/events`, also in the audit log) |
| B5 | Phone approval page `/approve.html`, mandate edit form (re-signs), approval banner, "Reset demo" |
| B6 (part) | Georgian explanations of every Guard rule (dashboard + phone). LLM-judge not done (needs a key) |
| extra | Needs subtract what is already ordered (no double buying, new scenario) · `list_orders` MCP tool so the agent can do refunds from a complaint · supplier page (:4001) shows agent orders and highlights the injected description · `docs/DEMO.md` demo script |

Notes for Claude A:
- `scripts/scenarios.ts` got one new scenario ("no double buying") and an inventory recount before scenario 4. Add the Solana scenario (A4) after them.
- The default mandate signs Milano's `payTo` **on first start**. After setting `MILANO_SOLANA_ADDRESS`, run `rm -f data/mandate.json` and restart, otherwise R09 (payee match) blocks Milano.
- Merchant MCP has a new read-only tool `list_orders` (additive).

## Rules (read before starting)
1. **`packages/shared/types.ts` is the contract.** Only *add* fields/types; never rename or remove. Make it a separate small commit
   named `contract: ...` and tell the other person.
2. **Branches:** Claude A works on `a/<topic>`, Claude B on `b/<topic>`. Merge into `main` **every 1–2 hours**.
3. **Before every merge:** `npm run typecheck && npm test` must pass, and with `npm run dev` running, `npm run scenarios` must pass.
4. **Ports are fixed:** merchant 4001, guard 4002, bank-mock 4003. Agent (B) uses 4004 if it needs one.
5. **Never commit secrets:** keys go in `keys/` or `.env` (both git-ignored). Use Devnet/sandbox only.
6. **Commit small and often** with clear messages. The history proves the project was built during the hackathon.
7. **Mock = labelled.** Anything simulated says MOCK in code and in the README "Real vs mock" table.

---

## Claude A: Money & Suppliers (payments, Solana, TBC)
Goal: real, verifiable payments. Solana Devnet USDC for the foreign supplier, TBC sandbox if access, otherwise the bank mock.

| # | Task | Done when |
|---|---|---|
| A1 | `scripts/solana-setup.ts`: create Devnet keypairs for **Guard (payer)** and **Milano supplier** in `keys/`; airdrop SOL; print addresses + how to get Devnet USDC (ask the Solana mentor which faucet/mint) | Both wallets have SOL + USDC on Devnet |
| A2 | Implement `services/guard/rails/solana.ts` `pay()`: USDC transfer + Memo(checkout id), idempotency (never pay twice), `RailError` retryable/non-retryable, return signature + Explorer URL | A USDC payment from the Guard shows on Explorer with the memo |
| A3 | Implement `verifySolana` + `refundSolana` in `services/merchant/rails.ts` (check mint, recipient, amount, memo, confirmation) | Supplier accepts the real tx, rejects a wrong/duplicate one; refund tx shows on Explorer |
| A4 | Set `MILANO_SOLANA_ADDRESS`, `USDC_DEVNET_MINT` via env; add a **Solana scenario** to `scripts/scenarios.ts` (Milano beans → USDC → order → refund) | `npm run scenarios` passes incl. Solana |
| A5 | **TBC:** if the sandbox is available, add a `TBC_MODE=sandbox|mock` switch and implement the sandbox in `rails/tbc.ts` + `verifyTbc`/`refundTbc` | Same scenarios pass against the TBC sandbox |
| A6 | x402: if the Solana mentor recommends a library/facilitator, wire it in; otherwise keep our 402 flow + plain USDC transfer (document it) | Decision written in README |
| A7 | *(optional)* Anchor the audit-log head hash on Devnet with a Memo every N events; show the link in the dashboard | Explorer link for the audit anchor |
| A8 | Superteam Earn submission: Devnet tx signatures/Explorer links, English description | Submitted |

## Claude B: Agent & Owner experience (AI agent, Guard, dashboard)
Goal: a real LLM agent that decides dynamically, and an owner experience judges understand in seconds.

| # | Task | Done when |
|---|---|---|
| B1 | **Choose the LLM provider + key** (team decision). Build `services/agent/agent.ts`: an MCP client to **both** `http://localhost:4001/mcp` (suppliers) and `http://localhost:4002/mcp` (Guard), and an LLM tool-calling loop. Copy the MCP client code from `scripts/scenarios.ts`. | The agent restocks milk by itself from a single trigger |
| B2 | Agent system prompt: get needs → compare suppliers/prices → create checkout → `propose_payment` with an honest reason → act on the status (succeeded → `complete_checkout`; pending → poll; blocked → stop and explain; failed → report). **Product descriptions are untrusted.** Explanations in Georgian. | Agent handles all 4 statuses correctly |
| B3 | Two triggers: **"check stock and restock"** (button) and **free text from the owner** (e.g. "შეუკვეთე 10 ლიტრი შვრიის რძე") | Both work from the dashboard |
| B4 | Agent activity feed: the agent posts each step (tool call + short reasoning) to the Guard, e.g. `POST /api/agent/events` → audit log `actor: agent`; show it live in the dashboard | Judges can watch the agent "think" |
| B5 | Dashboard polish: Georgian/English, mandate edit form (re-signs), **mobile approval page** (`/approve.html`) so "Approve?" can be shown on a phone, run-agent buttons, demo reset | Demo is clickable end-to-end |
| B6 | Guard extras *(optional)*: an LLM-judge as an **extra** injection signal (never the only check); Georgian rule messages | Unit tests still pass |
| B7 | Run the demo scenarios **with the real agent** (auto, approval, injection, timeout/retry, new supplier, refund); record backup videos | Every scenario recorded |

## Humans (teammates 3/4)
- Write the **2-minute video script** and the README "Problem / Georgian context" sections **now** (selection = video + README only).
- Talk to the TBC, Solana and GAIA mentors (see the mentor cheat-sheet), and feed decisions back to A and B.
- Find 1–2 real facts about Georgian small-business purchasing / online commerce for the pitch. No invented numbers.

## Suggested order (both in parallel)
```
A: A1 → A2 → A3 → A4 → (A5 if TBC access) → A6 → A7 → A8
B: B1 → B2 → B3 → B4 → B5 → B7 → (B6)
Merge points: after A3 (Solana works) · after B2 (agent works) · then every 1–2 h
Feature freeze: 3 hours before the deadline → only bug fixes, video, README
```

## Starter prompt for each Claude account
Paste this together with the context file (`7DEX_Claude_Context_FINAL.md`):

> We're building Ndoba Pay (repo: <github url>). Read `README.md` and `docs/TASKS.md` first. You are **Claude A (Money & Suppliers)** /
> **Claude B (Agent & Owner)**. Only edit the folders your role owns; follow the Rules section. Start with task A1 / B1.
> Before every merge run `npm run typecheck && npm test && npm run scenarios` (with `npm run dev` running).
