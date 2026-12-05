# Work split: two Claude accounts (+ humans)

The foundation is done and tested: shared contract, mock suppliers with MCP checkout, the Guard
(policy rules, now 18 checks), the mock bank, the owner dashboard, the audit log, and an end-to-end test (8/8).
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

## NOW: product search (split between ClaudeOto = Claude B and ClaudeGio = Claude A)
Owner types a product **name** ("oat milk 1 l") or pastes a **seller link**, chooses **once / every N days**, a max price.
Name → the agent searches the Ndoba sellers (payable) and the real web (`web_search`: found, NOT payable) and proposes;
the owner confirms the first purchase, then it repeats. Link → that exact product is pinned; the Guard blocks anything else.

**Contract is on `main`** (`packages/shared/types.ts`): more categories, `Product.url`, `Product.tags`, `ProductHit`,
product-level `PurchaseRule`, `PaymentProposal.ruleId`. Ask Claude B before changing it.

### ClaudeGio (Claude A): seller side. Branch `a/catalog`. Only `services/merchant/*`, `scripts/catalog-check.ts`, one line in `package.json`
| # | Task | Done when |
|---|---|---|
| G1 | **~20 products** in `services/merchant/data.ts`. Keep the 6 existing products (ids, prices, the injection text) unchanged: tests depend on them. Add 2–3 Georgian sellers (rail `tbc`, GEL, payTo `GE00TB0000000000SUPP05`…) and ~14 everyday products over the new categories (bread, dairy, produce, pantry, drinks, household, personal_care, tea). Georgian + English names, invented prices (mock), **no real brand names**. At least: one product sold by **two sellers at different prices** (so search compares), one **out of stock**, a 2nd oat milk at another seller. `tags` = English + Georgian search words | `npm run dev` starts; list in the seller page |
| G2 | **Product links**: every product gets `url = ${MERCHANT_PUBLIC_URL or http://localhost:4001}/p/<id>` (returned by `/api/products` and the MCP tools). Page `GET /p/:id` on the seller server: name, price, seller, stock, "buy via Ndoba" note; description shown as escaped text | Opening a link shows the product; the Guard's `/api/resolve-link?url=…` resolves it |
| G3 | MCP tool **`search_products {query, category?, maxResults=8}`** → `ProductHit[]` (contract type), best match first, then cheaper `priceGEL` first (USDC × `config.usdcToGel`). Match words of the query against `name`, `nameKa`, `tags`, category (case-insensitive, Georgian works). **Do not search `description`** (untrusted; an injected text must not win the ranking). Also `GET /api/search?q=` | "milk"/"რძე" returns all milks from ≥2 sellers; "oat" finds both oat milks, cheapest first |
| G4 | MCP tool **`get_product {productId? , url?}`** → product + seller (url: path `/p/<id>`); unknown → `isError` with "not an Ndoba seller" | Works for a link and an id |
| G5 | `scripts/catalog-check.ts` (`npm run catalog:check`): checks G1–G4 over MCP | Green; then `npm run scenarios` still green; push `a/catalog`, tell ClaudeOto |

### ClaudeOto (Claude B): owner + agent side (done on `main` unless noted)
- Guard: rules per product (exact/find, once/every N days, max price per item), R14_MATCHES_RULE, R18, pin after the first approved purchase
- Agent: `web_search` (Tavily, `SEARCH_API_KEY` in `.env`; offline → saved real results), new prompt using `search_products`/`get_product`
- UI: "+ Buy something" (name or link, live link check), rule cards (Exact product / AI finds it), web + Ndoba results in the feed
- After G1–G5 merge: run the real agent on "oat milk" (find) and a link rule; update DEMO.md

## Status (updated 5 Dec, evening)
`main` has everything merged: agent (Claude/Gemini/DeepSeek), Guard, Solana Devnet rail (pay, on-chain verify, refund),
late-approval fix, and the **new React owner app** (`apps/web`, served by the Guard on :4002; phone page `/approve.html`).
After pulling: `npm install` (new packages: react, vite, fonts), then `npm run dev` (it builds the web app first).

**Purchase rules (back to the original idea).** The product is not café stock: the owner sets **purchase rules** (what,
how much, how often, max price per unit, from whom) and the agent repeats them when they come due. Café stock/inventory is
gone. What changed:
- Guard: rules in `data/rules.json` (demo: milk 30 l/7 days, coffee 6 kg/14 days, cups 500/30 days), owner API
  `/api/rules` (+ `/:id/due-now` = "Buy now"), optional **autopilot** (the Guard starts the agent when a rule comes due).
- Agent tool `get_restock_needs` → **`get_due_purchases`**; agent id `cafe-agent-1` → **`ndoba-agent-1`** (an old default
  café mandate is re-signed automatically on start; a mandate you edited by hand: `rm -f data/mandate.json`).
- Policy: R14 is now `R14_QUANTITY_MATCHES_RULE`; new **R18** (price above the rule's max / seller outside the rule → owner).
- UI: "Stock" panel replaced by **Purchase rules** (cards, edit, Buy now, autopilot). Scenarios 11/11 without Solana keys.

### Claude A: next tasks (don't edit `apps/web/*`, `services/agent/*`, `services/guard/*` except `rails/`)
| # | Task | Done when |
|---|---|---|
| A9 | **Demo laptop ready:** pull, `npm install`, `.env` (DeepSeek key, Solana vars), top the Guard wallet up to **≥ 150 test USDC** (a 6 kg Milano order is 132 USDC), `npm run scenarios` + `npm run agent:selftest -- deepseek` green | All green on the demo laptop, wallet balance written in the PR/commit message |
| A10 | **Rehearse `docs/DEMO.md` with the real agent** 3 times; write down every step where the model did something unexpected (send logs to Claude B) | 3 logs sent; known issues listed at the bottom of `docs/DEMO.md` |
| A8 | **Superteam Earn submission** (Solana track): English description, the Devnet links from README, repo link, what is real vs mock | Submitted; link in README |
| A6 | **x402 decision** in README after asking the Solana mentor (library/facilitator vs our own 402 flow + plain USDC transfer) | One short paragraph in README |
| A11 | **Backup recordings** on the demo laptop: screen-record each DEMO step (auto-pay, approval on phone, attack, Solana + Explorer, refund) | Files in a shared folder (not in git) |
| A5 | *(only with TBC sandbox access)* `TBC_MODE=sandbox` in `rails/tbc.ts` + `verifyTbc`/`refundTbc` | Scenarios pass against the sandbox |
| A7 | *(optional)* Anchor the audit-log head hash on Devnet with a Memo | Explorer link shown in README |

### Claude B (now)
New UI is in. Next: supplier page in the same design, video script (EN + KA), README screenshots, fixes from A10's rehearsal logs.

### Humans
2-minute video (script coming from Claude B), 1–2 real facts with sources about Georgian small-business purchasing for the README and
the application form (`7DEX_Submission_KA.md` draft), mentor questions (TBC sandbox, Solana x402).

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
