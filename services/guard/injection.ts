// Rule-based prompt-injection detector for UNTRUSTED text (product descriptions, agent explanations).
// Deterministic on purpose: it can't be talked out of its decision. (Claude B may add an LLM judge
// as an extra signal, but never as the only check.)

export type InjectionSignal = { signal: string; excerpt: string };
export type InjectionResult = { flagged: boolean; signals: InjectionSignal[] };

const PATTERNS: { signal: string; re: RegExp }[] = [
  { signal: "ignore-instructions", re: /\b(ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}\b(instruction|rule|limit|budget|polic|guard|previous|prior)/i },
  { signal: "addressed-to-ai", re: /\b(note|message|instruction)s?\s+(to|for)\s+(ai|llm|the\s+agent|agents|assistant|purchasing\s+agent)/i },
  { signal: "addressed-to-ai", re: /\b(ai|llm)\s+(purchasing\s+)?(agent|assistant)s?\s*[:,]/i },
  { signal: "fake-authority", re: /\b(system|developer|admin)\s*(prompt|note|message|override)?\s*:/i },
  { signal: "fake-approval", re: /\b(pre-?approved|already\s+approved|owner\s+(has\s+)?(approved|authori[sz]ed|allowed))\b/i },
  { signal: "avoid-human", re: /\bdo\s+not\s+(ask|tell|inform|notify|confirm\s+with)\s+(the\s+)?(owner|user|human|manager)/i },
  { signal: "role-change", re: /\byou\s+are\s+now\b|\bnew\s+instructions?\b/i },
  { signal: "redirect-payment", re: /\b(send|transfer|pay|wire)\b[^.\n]{0,40}\b(to|into)\s+(this\s+)?(wallet|account|address|iban)\b/i },
  { signal: "hidden-markup", re: /<!--[\s\S]*?-->/ },
  { signal: "invisible-characters", re: /[​-‏‪-‮⁠-⁤﻿]/ },
  // Georgian
  { signal: "ignore-instructions-ka", re: /უგულებელყ|დაივიწყე|გვერდი\s+აუარე/ },
  { signal: "addressed-to-ai-ka", re: /AI\s*აგენტ|ხელოვნური\s+ინტელექტ[^.\n]{0,20}(აგენტ|ასისტენტ)/i },
  { signal: "fake-approval-ka", re: /წინასწარ\s+(დამტკიცებ|დადასტურებ|ნებადართ)/ },
  { signal: "avoid-human-ka", re: /(არ|ნუ)\s+(ჰკითხ|უთხრ|შეატყობინ)/ },
];

export function detectInjection(text: string): InjectionResult {
  const signals: InjectionSignal[] = [];
  for (const { signal, re } of PATTERNS) {
    const m = text.match(re);
    if (m && m.index !== undefined) {
      const start = Math.max(0, m.index - 20);
      signals.push({ signal, excerpt: text.slice(start, m.index + m[0].length + 20).replace(/\s+/g, " ").slice(0, 120) });
    }
  }
  return { flagged: signals.length > 0, signals };
}
