// Append-only, hash-chained audit log. Each entry stores the hash of the previous one,
// so any later edit breaks the chain and `verify()` reports where.

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AuditEvent } from "./types.js";

const GENESIS = "0".repeat(64);

function hashOf(e: Omit<AuditEvent, "hash">): string {
  const body = JSON.stringify([e.seq, e.ts, e.actor, e.type, e.data, e.prevHash]);
  return createHash("sha256").update(body).digest("hex");
}

export class AuditLog {
  private events: AuditEvent[] = [];
  private listeners: ((e: AuditEvent) => void)[] = [];

  constructor(private file?: string) {
    if (file && existsSync(file)) {
      this.events = readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as AuditEvent);
    }
    if (file) mkdirSync(dirname(file), { recursive: true });
  }

  append(actor: string, type: string, data: Record<string, unknown> = {}): AuditEvent {
    const prev = this.events.at(-1);
    const base = {
      seq: (prev?.seq ?? 0) + 1,
      ts: new Date().toISOString(),
      actor,
      type,
      // A frozen copy: callers often pass live objects (a rule, a payment) that change later; the log must not.
      data: JSON.parse(JSON.stringify(data)) as Record<string, unknown>,
      prevHash: prev?.hash ?? GENESIS,
    };
    const event: AuditEvent = { ...base, hash: hashOf(base) };
    this.events.push(event);
    if (this.file) appendFileSync(this.file, JSON.stringify(event) + "\n");
    for (const l of this.listeners) l(event);
    return event;
  }

  list(sinceSeq = 0): AuditEvent[] {
    return this.events.filter((e) => e.seq > sinceSeq);
  }

  head(): string {
    return this.events.at(-1)?.hash ?? GENESIS;
  }

  onAppend(fn: (e: AuditEvent) => void) {
    this.listeners.push(fn);
  }

  /** Returns { ok: true } or the first sequence number where the chain is broken. */
  verify(): { ok: true; count: number } | { ok: false; brokenAt: number } {
    let prevHash = GENESIS;
    for (const e of this.events) {
      const { hash, ...rest } = e;
      if (e.prevHash !== prevHash || hashOf(rest) !== hash) return { ok: false, brokenAt: e.seq };
      prevHash = hash;
    }
    return { ok: true, count: this.events.length };
  }
}
