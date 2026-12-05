// LLM providers for the purchasing agent. One small interface, two implementations:
//   LLM_PROVIDER=claude  (default) → Anthropic Messages API via the official SDK
//   LLM_PROVIDER=gemini            → Google Gemini generateContent via fetch
//   LLM_PROVIDER=deepseek          → DeepSeek chat completions (OpenAI-compatible) via fetch
// The key is read from LLM_API_KEY (in .env, never committed).

import Anthropic from "@anthropic-ai/sdk";

export type ToolDef = { name: string; description: string; inputSchema: Record<string, unknown> };
export type ToolCall = { id: string; name: string; args: Record<string, unknown> };
export type ToolOutput = { id: string; name: string; text: string; isError: boolean };
export type Turn = { text: string; calls: ToolCall[]; done: boolean };

export interface Llm {
  readonly label: string;
  /** Ask the model for its next turn (after the user prompt or the latest tool results). */
  next(): Promise<Turn>;
  /** Give the model the results of the tool calls from its last turn. */
  addToolResults(results: ToolOutput[]): void;
}

export function createLlm(system: string, userPrompt: string, tools: ToolDef[]): Llm {
  const provider = (process.env.LLM_PROVIDER ?? "claude").toLowerCase();
  if (provider === "claude") return new ClaudeLlm(system, userPrompt, tools);
  if (provider === "gemini") return new GeminiLlm(system, userPrompt, tools);
  if (provider === "deepseek") return new DeepSeekLlm(system, userPrompt, tools);
  throw new Error(`Unknown LLM_PROVIDER "${provider}" (use "claude", "gemini" or "deepseek")`);
}

// ───────────────────────────── Claude ─────────────────────────────
class ClaudeLlm implements Llm {
  readonly label: string;
  private client: Anthropic;
  private model = process.env.LLM_MODEL || "claude-opus-5-5";
  private messages: Anthropic.Beta.BetaMessageParam[];
  private tools: Anthropic.Beta.BetaTool[];

  constructor(private system: string, userPrompt: string, tools: ToolDef[]) {
    // Falls back to the SDK's own credential lookup (ANTHROPIC_API_KEY, `ant auth login`) when LLM_API_KEY is unset.
    this.client = new Anthropic(process.env.LLM_API_KEY ? { apiKey: process.env.LLM_API_KEY } : {});
    this.label = `claude (${this.model})`;
    this.messages = [{ role: "user", content: userPrompt }];
    this.tools = tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: { type: "object", ...stripSchemaMeta(t.inputSchema) } as Anthropic.Beta.BetaTool.InputSchema,
    }));
  }

  async next(): Promise<Turn> {
    const res = await this.client.beta.messages.create({
      model: this.model,
      max_tokens: 16000,
      system: this.system,
      tools: this.tools,
      messages: this.messages,
      output_config: { effort: (process.env.LLM_EFFORT as "low" | "medium" | "high") ?? "medium" },
      // On a safety-classifier decline, the API re-runs the request on a fallback model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    // Append the whole content (thinking blocks included), unchanged.
    this.messages.push({ role: "assistant", content: res.content });

    if (res.stop_reason === "refusal") {
      return { text: "(the model declined this request)", calls: [], done: true };
    }
    const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
    const calls = res.content.flatMap((b) =>
      b.type === "tool_use" ? [{ id: b.id, name: b.name, args: (b.input ?? {}) as Record<string, unknown> }] : [],
    );
    return { text, calls, done: calls.length === 0 };
  }

  addToolResults(results: ToolOutput[]) {
    // All results of one turn go back in a single user message.
    this.messages.push({
      role: "user",
      content: results.map((r) => ({ type: "tool_result" as const, tool_use_id: r.id, content: r.text, is_error: r.isError })),
    });
  }
}

// ───────────────────────────── Gemini ─────────────────────────────
type GeminiPart = { text?: string; functionCall?: { name: string; args?: Record<string, unknown> }; [k: string]: unknown };
type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };

class GeminiLlm implements Llm {
  readonly label: string;
  private model = process.env.LLM_MODEL || "gemini-2.5-flash";
  private contents: GeminiContent[];
  private functionDeclarations: unknown[];

  constructor(private system: string, userPrompt: string, tools: ToolDef[]) {
    if (!process.env.LLM_API_KEY) throw new Error("LLM_API_KEY is not set (put it in .env)");
    this.label = `gemini (${this.model})`;
    this.contents = [{ role: "user", parts: [{ text: userPrompt }] }];
    this.functionDeclarations = tools.map((t) => ({
      name: t.name,
      description: t.description,
      parametersJsonSchema: { type: "object", ...stripSchemaMeta(t.inputSchema) },
    }));
  }

  async next(): Promise<Turn> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": process.env.LLM_API_KEY! },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: this.system }] },
        contents: this.contents,
        tools: [{ functionDeclarations: this.functionDeclarations }],
      }),
    });
    if (!res.ok) throw new Error(`Gemini ${res.status}: ${await res.text()}`);
    const data = (await res.json()) as { candidates?: { content?: GeminiContent }[] };
    const content = data.candidates?.[0]?.content ?? { role: "model", parts: [] };
    this.contents.push({ role: "model", parts: content.parts ?? [] }); // keep parts unchanged (thought signatures)

    const parts = content.parts ?? [];
    const text = parts.flatMap((p) => (p.text && !p.thought ? [p.text] : [])).join("\n");
    const calls = parts.flatMap((p, i) =>
      p.functionCall ? [{ id: `${p.functionCall.name}#${i}`, name: p.functionCall.name, args: p.functionCall.args ?? {} }] : [],
    );
    return { text, calls, done: calls.length === 0 };
  }

  addToolResults(results: ToolOutput[]) {
    this.contents.push({
      role: "user",
      parts: results.map((r) => ({
        functionResponse: { name: r.name, response: r.isError ? { error: r.text } : { result: r.text } },
      })),
    });
  }
}

// ───────────────────────────── DeepSeek ─────────────────────────────
type OaToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type OaMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: OaToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

class DeepSeekLlm implements Llm {
  readonly label: string;
  private model = process.env.LLM_MODEL || "deepseek-chat";
  private baseUrl = process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com";
  private messages: OaMessage[];
  private tools: unknown[];

  constructor(system: string, userPrompt: string, tools: ToolDef[]) {
    if (!process.env.LLM_API_KEY) throw new Error("LLM_API_KEY is not set (put it in .env)");
    this.label = `deepseek (${this.model})`;
    this.messages = [
      { role: "system", content: system },
      { role: "user", content: userPrompt },
    ];
    this.tools = tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: { type: "object", ...stripSchemaMeta(t.inputSchema) } },
    }));
  }

  async next(): Promise<Turn> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.LLM_API_KEY}` },
      body: JSON.stringify({ model: this.model, messages: this.messages, tools: this.tools, max_tokens: 4096 }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`DeepSeek ${res.status}: ${await res.text()}`);
    const data = (await res.json()) as {
      choices?: { message?: { content?: string | null; tool_calls?: OaToolCall[] }; finish_reason?: string }[];
    };
    const msg = data.choices?.[0]?.message ?? {};
    const toolCalls = msg.tool_calls ?? [];
    // Send back only content + tool_calls (never reasoning_content: the API rejects it in history).
    this.messages.push({ role: "assistant", content: msg.content ?? null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });

    const calls: ToolCall[] = toolCalls.map((c) => {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(c.function.arguments || "{}");
      } catch {
        args = { _invalid_json: c.function.arguments }; // the tool returns an error and the model can retry
      }
      return { id: c.id, name: c.function.name, args };
    });
    return { text: msg.content ?? "", calls, done: calls.length === 0 };
  }

  addToolResults(results: ToolOutput[]) {
    for (const r of results) {
      this.messages.push({ role: "tool", tool_call_id: r.id, content: r.isError ? `ERROR: ${r.text}` : r.text });
    }
  }
}

/** MCP tool schemas carry JSON-Schema metadata some providers reject. */
function stripSchemaMeta(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _s, type: _t, ...rest } = schema;
  return rest;
}
