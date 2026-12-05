# AI purchasing agent (OWNER: Claude B)

An LLM with tool calling that repeats the owner's purchases (purchase rules) through MCP. It connects to the supplier platform
(`http://localhost:4001/mcp`) and the Guard (`http://localhost:4002/mcp`), lists their tools and gives them to the model.
It can only **propose** payments; the Guard decides and pays.

```bash
npm run dev                                   # terminal 1
npm run agent                                 # terminal 2: "Buy what the purchase rules say is due now."
npm run agent -- "შეუკვეთე 10 ლიტრი შვრიის რძე"   # free-text trigger
```

No key yet? `npm run agent:selftest` (services up) runs the agent against a **fake** model that replays a fixed
conversation: it checks the plumbing (tool routing, Guard, owner-approval wait, feed) for free, not the real model's choices.

## Setup (`.env`, never committed)
| Var | Default | |
|---|---|---|
| `LLM_PROVIDER` | `claude` | `claude` (Anthropic SDK), `gemini` or `deepseek` (REST, OpenAI-compatible) |
| `LLM_API_KEY` | – | Anthropic, Gemini or DeepSeek key. For Claude, if unset the SDK uses `ANTHROPIC_API_KEY` or `ant auth login` |
| `LLM_MODEL` | `claude-opus-5-5` / `gemini-2.5-flash` / `deepseek-chat` | |
| `LLM_EFFORT` | `medium` | Claude only: `low` is faster/cheaper |

## Behaviour
- Starts with `get_due_purchases` + `get_mandate`, compares sellers/prices within each rule (max unit price, preferred sellers), buys only what is due.
- Product descriptions are **untrusted** (the Guard blocks injections anyway; the demo shows both layers).
- Pays only via `propose_payment`; the code forces `agentId = ndoba-agent-1` (identity is config, not a model choice).
- `succeeded` → `complete_checkout` · `pending_approval` → local tool `wait_for_owner_decision` (polls every 3 s, max 60 s;
  approve on the dashboard http://localhost:4002) · `blocked` → stops and explains · `failed` → reports.
- Max 15 steps (`AGENT_MAX_STEPS`). Final answer: a short Georgian summary for the owner.

Files: `agent.ts` (MCP clients, loop, step log), `llm.ts` (provider adapters).

## Web search (find, never pay)
`web_search` searches the open web (Tavily, `SEARCH_API_KEY` in `.env`, free tier) so the agent can tell the owner what a
product costs elsewhere. Results are marked `payable: false`, scanned for injection text, and at most 2 searches run per
agent run. Live answers are saved to `data/web-cache.json`; without a key or internet the agent gets the saved results of
the most similar earlier real search, labelled with their date, never invented ones.
