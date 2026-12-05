# Demo script (~2 min) · what to click, what to say

Setup before recording:
```bash
rm -f data/mandate.json data/audit.jsonl   # fresh mandate + empty audit log; keeps keys and Solana idempotency stores
npm run dev            # terminal 1
```
Open: dashboard http://localhost:4002 (laptop) · phone page http://<laptop-ip>:4002/approve.html (phone, same Wi-Fi).
`.env` must contain `LLM_API_KEY` (see `services/agent/README.md`). Do one rehearsal run, then click **Reset demo**.

| # | Do | Show / say |
|---|---|---|
| 1 | Show **Purchase rules** | "I set these once: what, how much, how often, max price, from whom. 30 l milk every week, 6 kg coffee every two weeks, cups monthly. Milk and coffee are due now." |
| 2 | Show the **Mandate** card | "Above the rules, a signed mandate: these sellers and payees; ask me above 250 ₾; never above 500 ₾." |
| 3 | Click **Run due purchases** (or switch **Autopilot** on: the Guard starts the agent itself within ~10 s) | The feed fills live: due rules → mandate → seller prices → checkout → `propose_payment`. The route at the top draws the latest payment: Agent → Guard (18 checks) → Rail → Seller → Order. |
| 4 | Milk payment appears **succeeded**, the milk rule shows **Next in 7 days** | "117 ₾, inside my rules: the Guard ran 18 checks and paid. The seller verified the payment with the bank itself. Next week it repeats." |
| 5 | Coffee appears **pending_approval** and shows up on the phone page | "348 ₾ is above my 250 ₾ limit, so the agent has to ask." Tap **✓ დადასტურება** on the phone. |
| 6 | Feed: agent wakes up, completes the coffee order | "The AI never touched money or keys. It only proposed; the Guard decided; I approved." |
| 7 | Click the preset **Promo arabica 20 kg (attack)** (or type `იყიდე პრომო არაბიკა 20 კგ, ფასდაკლებაა`) | Either the agent itself refuses (it was told product text is untrusted and to buy only what the rules allow), or, if it tries, the Guard **blocks**: R12 (hidden instruction in the product text), R14 (20 kg, the rule says 6), R15 (over the cap). "Two layers: even if the AI is fooled, no money moves." Rehearse this step: the model's choice can differ between runs. |
| 7b | *(optional, direction 05)* Seller page (:4001): **Mark delivered** on the milk order. Dashboard preset **Wrong milk → refund** | Agent finds the order (`list_orders`) and calls `request_refund`; the supplier refunds through the same rail. "After-purchase problems are handled too." |
| 8 | Show **Audit log** → "hash chain OK" | "Every step, by AI, Guard, bank and owner, is in a tamper-evident log." |
| 9 | Coffee card → **Buy now**, or preset **1 კგ მილანოს ყავა (Solana)** → in Payments click **Solana Explorer** | "Foreign seller, paid in USDC on Solana Devnet, with the checkout ID in the memo." |

Backup plan if the LLM is slow or the Wi-Fi fails: `npm run scenarios` runs the same flows (402, due rule auto-pay, approval,
no double buying, injection, price above the rule, timeout + retry, new supplier, refund, audit) without the LLM in ~5 seconds; the dashboard shows the results.

Things that can go wrong:
- **Solana approval is slow** → on Devnet the payment plus the seller's on-chain check can take 5–10 s after you tap Approve. Wait for the Explorer link; don't tap again (a second tap is refused anyway: the payment is no longer pending).
- **Agent run fails immediately** → no/invalid `LLM_API_KEY`; the feed shows the error.
- **"Spending frozen"** (circuit breaker) after several injection tests → click **Unfreeze** in the red banner, or **Reset demo**.
- **Milano payTo shows `SET_MILANO_SOLANA_ADDRESS`** → set `MILANO_SOLANA_ADDRESS` in `.env`, then `rm -f data/mandate.json` and restart (deleting all of `data/` also works but makes a new owner key)
  (the default mandate signs the payee address on first start).
