# Ndoba Pay (ნდობა)
**Agent-ready checkout for Georgian sellers, with an independent Guard between AI agents and money.**
GAIA National AI Hackathon 2026 · Team **7DEX** · Directions **01 Mandates & Human Control** + **03 Agent-Ready Georgian Merchant**, with **02 Security** and basic **05 Post-purchase**.

> 🎥 2-minute video: _TODO_ · Solana Devnet proof: [order payment, 18 USDC, verified on-chain by the supplier](https://explorer.solana.com/tx/4qxHHBEttoccbezMhLLnoq32CQ2cny4EH86aqRPqCN8Ry5BUvA21ZeV64aWxGDmpWCgM1kDocziSBZwxAw3apz6z?cluster=devnet) · [refund, 18 USDC back to the Guard](https://explorer.solana.com/tx/3w65HEoahGB4XMFHnV7BU1fByDJjViKY1upKSkEwejFMdzZR2n9a37duDmzKcSyMYoMzfJqTYa8VcG5Dnr1U9LtR?cluster=devnet)

---

## The problem
People and small businesses buy the same things again and again: milk every week, coffee every two weeks, cups every
month. Each time someone has to open a seller's website, pick the same items and pay. An AI agent could repeat these
purchases, but:
1. **Georgian sellers aren't agent-ready.** Websites are built for humans, and global agent-payment standards (AP2, UCP, ACP) run on Stripe/Visa, not on Georgian bank rails.
2. **Nobody should trust an AI with money.** Agents make mistakes and can be manipulated, e.g. by instructions hidden in a product description.

_TODO (team): 1–2 real facts about Georgian small-business purchasing / e-commerce._

## The solution
- The owner says **what** to buy: a product **name** ("oat milk 1 l": the agent searches the sellers and proposes; the
  owner confirms the first purchase) or a seller's product **link** (that exact product is pinned), **how many**,
  **once or every N days**, and a **max price per item**. Above them sits a **signed mandate**
  (AP2-style): allowed sellers and their payees, per-order cap, approval threshold, weekly budget.
- When a rule comes due, the **AI agent** repeats the purchase: it compares sellers, checks out, and explains its choice.
  It can also **search the real web** to show what a product costs elsewhere: found, never paid there (only sellers
  connected to Ndoba can be paid).
  With **autopilot** on, the Guard starts the agent by itself; the owner can also press **Buy now** or give a free-text task.
- Sellers get an **agent-ready MCP checkout** (UCP-style): catalog → checkout → "402 Payment Required" → pay → order.
- An independent **Guard** checks every payment *before* it happens (18 deterministic checks), including that the order
  matches a due rule (no double buying, no extras). **The AI only proposes; the Guard decides; the AI never holds money or keys.** **The AI only proposes; the Guard decides; the AI never holds money or keys.**
- Unusual cases (over threshold, over budget, above the rule's price, a seller outside the rule, a purchase no rule
  covers) → the **owner approves**. Manipulation → **blocked**.
- Payments go through a **Georgian bank rail** (the **TBC Bank API sandbox**, or our mock bank by default) or **USDC on Solana Devnet** (foreign supplier). Refunds, failures, retries, callbacks and a **hash-chained audit log** are included.

## Architecture
```
 OWNER ── purchase rules + signed mandate (ed25519, AP2-style) ──┐   dashboard :4002 (rules / approve / audit)
                                               ▼
 AI PURCHASING AGENT (LLM, tool calling) ┌──────────────── GUARD :4002 ────────────────┐
   │  MCP ──────────────────────────────▶ get_due_purchases · get_mandate ·           │
   │                                    │ propose_payment · get_payment_status         │
   │                                    │ policy engine (18 checks) · approvals ·      │
   │                                    │ circuit breaker · audit log (hash chain)     │
   │                                    │ ONLY holder of payment credentials ──────────┼──▶ RAILS
   │                                    └──────────────────────────────────────────────┘    ├ bank: TBC API sandbox, or MOCK :4003
   │  MCP                                                                                   └ Solana Devnet USDC
   ▼                                                                                              │
 SUPPLIER PLATFORM :4001 (UCP-style)                                                              │
   list_suppliers · get_products · create_checkout ·                                              │
   complete_checkout (402 → verify payment WITH THE RAIL → order) · get_order_status · request_refund ◀┘
```
Components are separate processes. The Guard never trusts the agent's numbers: it re-reads the checkout from the seller, what is due from the owner's purchase rules, and the payee from the signed mandate.

### Payment flow (x402-style, two phases)
1. Agent `create_checkout` → the supplier returns `paymentRequirements` (amount, rail, payTo, reference).
2. Agent `complete_checkout` without payment → **402 Payment Required**.
3. Agent `propose_payment` → Guard runs 18 checks → **approved** (pays) / **needs_approval** (owner) / **blocked**.
4. Guard pays via the rail (idempotency key, retries) → returns `paymentProof`.
5. Agent `complete_checkout` with the proof → the supplier **verifies with the rail itself** → order.

### Solana rail (foreign supplier, USDC on Devnet)
- The Guard's wallet pays `paymentRequirements.amount` USDC to the supplier's address, with a **Memo = checkout id**.
  Retries reuse the same signature (idempotency store), so a timeout never pays twice.
- The supplier **verifies on-chain itself**: transaction confirmed, no error, memo equals this checkout, the supplier's
  USDC balance grew by exactly the checkout total. A signature can't be reused for another checkout.
- Refunds: the supplier's own wallet sends the USDC back to the token account the payment came from (memo `refund:<tx>`).
- Proof from `npm run scenarios`: [payment](https://explorer.solana.com/tx/4qxHHBEttoccbezMhLLnoq32CQ2cny4EH86aqRPqCN8Ry5BUvA21ZeV64aWxGDmpWCgM1kDocziSBZwxAw3apz6z?cluster=devnet) (memo = checkout id) · [refund](https://explorer.solana.com/tx/3w65HEoahGB4XMFHnV7BU1fByDJjViKY1upKSkEwejFMdzZR2n9a37duDmzKcSyMYoMzfJqTYa8VcG5Dnr1U9LtR?cluster=devnet) (memo `refund:<payment tx>`).
- Run `npm run solana:setup` once (Devnet keypairs in `keys/`, git-ignored), then the Solana scenario runs in `npm run scenarios`.

## Standards & protocols
| Layer | What we use | Why |
|---|---|---|
| Agent ↔ tools | **MCP** (Streamable HTTP) | Any MCP-capable agent can buy, not just ours |
| Checkout | **UCP-style** tools (`create_checkout`, `complete_checkout`, …) | Same shape as the emerging agentic-commerce standard |
| Payment request | **x402-style** "402 Payment Required" + `paymentRequirements` | Machine-readable "what to pay, to whom, on which rail" |
| Authorization | **AP2-style signed mandate** (ed25519 over canonical JSON) | Cryptographic proof of what the owner allowed, including payees |
| Settlement | Georgian bank rail (**TBC Bank API sandbox**, BIS Transfers; mock bank by default) · **Solana Devnet USDC** | Local rail for Georgian suppliers, stablecoin for foreign ones |

## Security model: Guard rules
| Rule | Outcome |
|---|---|
| R01 mandate signature valid & from the owner's key · R02 mandate valid now · R03 agent identity | blocked |
| R04 circuit breaker (3 blocked attempts / 10 min or 6 payments / hour) | blocked until the owner resets |
| R05 checkout open · R06 no duplicate payment · R07 supplier match · R08 **amount matches the real checkout** | blocked |
| R09 **payee matches the signed mandate** (anti payee-swap) · R11 category allowed | blocked |
| R10 supplier not in the mandate | needs approval |
| R12 **prompt injection in supplier text** · R13 manipulation patterns in the agent's reason | blocked |
| R14 the order matches the **owner's rule**: the pinned product and seller (else blocked), the rule is due (bought this cycle: blocked), item count (more: approval, >2×: blocked); a "find" rule's first purchase or a purchase with no rule: owner approves | blocked / approval |
| R15 hard cap per order | blocked |
| R16 approval threshold · R17 weekly budget | needs approval |
| R18 the rule's own terms: price per item above the rule's maximum, or a seller outside the rule's preferred list | needs approval |

The owner can approve `needs_approval` rules, never `blocked` ones (the Guard re-checks on approval).

## Error scenarios handled
| Scenario | Handling |
|---|---|
| Bank times out after charging | Retry with the same idempotency key → charged exactly once |
| Bank timeout before charging / 5xx | Retry with backoff (3 attempts), then `failed`, owner informed |
| Card/bank decline | Non-retryable → `failed` with reason |
| Payment proof for the wrong amount/payee/checkout, or reused | Supplier rejects (verifies with the rail itself) |
| Prompt injection in product text | Blocked + audit + counts toward the circuit breaker |
| Owner doesn't approve | Payment `rejected`; agent told to stop |
| Wrong delivery | `request_refund` → refund through the rail → `refunded` / `refund_failed` |
| Tampered audit log | `GET /api/audit/verify` shows where the chain breaks |

## Real vs mock
| Real | Mock / simulated |
|---|---|
| MCP servers, UCP-style checkout, 402 flow | Sellers, products, the demo purchase rules (milk, coffee, cups) |
| Guard policy engine, ed25519 mandates, audit hash chain | **Bank rail by default = MOCK bank** (`services/bank-mock`); with `TBC_CLIENT_ID`/`SECRET` it uses the **real TBC Bank API sandbox** (see below) |
| **TBC Bank API sandbox** (BIS Transfers): OAuth token, transfer, lookup by our id, status; checked with `npm run tbc:check` | The TBC sandbox itself is mocked by TBC: no real money, only TBC's two test accounts, so the seller's (invented) account goes in the transfer text. The seller confirms only the transfer **status** with TBC (the sandbox returns nothing more); a live seller would also match amount and reference in its own account movements. Non-sandbox URLs are refused unless `TBC_ALLOW_LIVE=1` |
| **Solana Devnet USDC payments**: Guard pays with a memo (checkout id), the supplier verifies on-chain (mint, recipient, amount, memo, no reuse) and refunds from its own wallet | Owner's signing key lives on the demo server (production: owner's device/passkey) |
| AI agent with LLM tool calling (`services/agent`, Claude or Gemini) | Delivery events (`/api/orders/:id/deliver`) |

## Trade-offs
- **Rule-based injection detection** is predictable but can miss novel phrasing. That's why it's layered with checks the attacker can't talk around: amount, payee, quantity vs the rule, limits.
- **Web search finds, Ndoba pays.** Open-web shops have no agent checkout and paying them would need a real card, so web results are shown for comparison only.
- **The Guard holds the payment credentials** (custodial). It's simpler and works for bank rails; an on-chain spending-limit program would remove that trust for the Solana rail (roadmap).
- **The owner API has no login in the demo** (it runs on localhost; the phone page is on the same Wi-Fi). In production the
  owner approves from an authenticated device (passkey), and the agent's activity feed would need the agent's own credential.
- **A mock bank** lets us demo declines, timeouts and refunds deterministically; the real TBC sandbox runs behind the same interface (`TBC_RAIL=mock` forces the mock, e.g. for the timeout scenario).

## Scaling
Services are stateless apart from their stores (swap in-memory maps for Postgres); the Guard is per-business (one mandate key per owner); suppliers onboard by exposing the same MCP tools; new rails plug into the `PaymentRail` interface.

## Run it
```bash
npm install
npm run dev          # bank-mock :4003, suppliers :4001 (MCP /mcp), guard + dashboard :4002 (MCP /mcp)
npm run scenarios    # end-to-end test harness: 402, due rule auto-pay, approval, no double buying, injection, price above the rule, timeout+retry, new supplier, refund, audit
npm test             # policy-engine unit tests
npm run agent        # the AI agent (needs LLM_API_KEY in .env, see services/agent/README.md)
npm run agent -- "იყიდე 1 კგ მილანოს ყავა"
```
Open the owner dashboard at http://localhost:4002 and the seller view at http://localhost:4001.

The dashboard shows the **purchase rules** (add, edit, Buy now, autopilot), can **run the agent** (due purchases or a free-text task) and shows its steps live (what it reads, what it
proposes, what the Guard answers). `http://localhost:4002/approve.html` is the **phone approval page** for the owner.
Guard rules are explained in Georgian. "Reset demo" restores the demo rules and payments (the audit log is append-only and kept).

`scripts/scenarios.ts` is a **test harness** with fixed inputs. The product's agent is an LLM that makes these decisions dynamically (`services/agent`).

## Team 7DEX
_TODO_
