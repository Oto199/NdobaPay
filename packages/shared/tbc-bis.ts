// Minimal client for TBC Bank "Business Integration Services" (BIS) – Transfers.
// Docs: https://developers.tbcbank.ge/docs/bis-overview.md
//
// - OAuth 2.0 client credentials (HTTP Basic client_id:client_secret) → Bearer token, cached until expiry.
// - POST /bab/v1/transfers/single           creates a transfer order (207: succeeded[] / failed[])
// - GET  /bab/v1/transfers/single/{extId}   finds our transfer again by OUR id (idempotent retries)
// - GET  /bab/v1/transfers/single/{id}/status
//
// Sandbox (https://test-api.tbcbank.ge) is MOCKED BY TBC: no real money moves and only the test accounts
// GE29TB7777777777777777 / GE29TB9999999999999999 are accepted. Credentials: free developer account on
// developers.tbcbank.ge → new App → enable "BIS - Transfers - Test" → Key = client_id, Secret = client_secret.
// Never commit them: .env only.

export const SANDBOX_URL = "https://test-api.tbcbank.ge";
export const SANDBOX_PAYER = "GE29TB7777777777777777";
export const SANDBOX_PAYEE = "GE29TB9999999999999999";

/** Bank statuses (docs table) grouped into what matters for a payment. */
const DONE = new Set(["finished", "completed"]);
const FAILED = new Set(["failed", "error", "cancelled", "deleted"]);
export type TransferState = "done" | "failed" | "pending";
export const stateOf = (bankStatus: string): TransferState => {
  const s = bankStatus.trim().toLowerCase();
  return DONE.has(s) ? "done" : FAILED.has(s) ? "failed" : "pending";
};

export class BisError extends Error {
  constructor(
    message: string,
    public status: number,
    /** Bank problem code, e.g. DUPLICATED_SINGLE_TRANSFER_REQUEST, VALIDATION_ERROR. */
    public code?: string,
  ) {
    super(message);
  }
  /** Network trouble, 5xx, 429: the same request may be sent again. */
  get retryable() {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

export type BisCreds = { clientId: string; clientSecret: string; baseUrl?: string };

export type TransferOrder = {
  externalId: string;
  debitAccount: string;
  creditAccount: string;
  amount: number;
  currency: "GEL" | "USD" | "EUR";
  /** max 140 chars (bank rule) */
  description: string;
  /** max 210 chars */
  additionalDescription?: string;
};

export type TransferStatus = { transferId: string; bankStatus: string; state: TransferState; reason?: string };

export function bisCredsFromEnv(prefix = "TBC"): BisCreds | undefined {
  const clientId = process.env[`${prefix}_CLIENT_ID`];
  const clientSecret = process.env[`${prefix}_CLIENT_SECRET`];
  if (!clientId || !clientSecret) return undefined;
  return { clientId, clientSecret, baseUrl: process.env.TBC_API_URL || SANDBOX_URL };
}

export class BisClient {
  private token?: { value: string; until: number };
  readonly baseUrl: string;

  constructor(private creds: BisCreds) {
    this.baseUrl = (creds.baseUrl || SANDBOX_URL).replace(/\/+$/, "");
  }

  get isSandbox() {
    return /test-api\.tbcbank\.ge/.test(this.baseUrl);
  }

  private async fetchJson(path: string, init: RequestInit, timeoutMs = 8000): Promise<{ status: number; body: any }> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new BisError(`TBC API unreachable: ${(e as Error).message}`, 0);
    }
    const text = await res.text();
    let body: any = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = { raw: text.slice(0, 300) };
    }
    return { status: res.status, body };
  }

  private static problem(body: any): { code?: string; message: string } {
    const code = body?.code ?? body?.error;
    const message =
      body?.detail ?? body?.title ?? body?.error_description ?? body?.message ?? (Array.isArray(body?.errors) ? body.errors.join("; ") : undefined) ?? body?.raw ?? "";
    return { code, message: String(message) };
  }

  async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.until) return this.token.value;
    const basic = Buffer.from(`${this.creds.clientId}:${this.creds.clientSecret}`).toString("base64");
    const { status, body } = await this.fetchJson("/oauth/token", {
      method: "POST",
      headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: "bab_transfers" }).toString(),
    });
    if (status !== 200 || !body.access_token) {
      const p = BisClient.problem(body);
      throw new BisError(`TBC token request failed (${status}): ${p.message || p.code}`, status, p.code);
    }
    const ttl = Number(body.expires_in) || 300;
    this.token = { value: body.access_token, until: Date.now() + Math.max(ttl - 60, 30) * 1000 };
    return this.token.value;
  }

  private async authed(path: string, init: RequestInit = {}) {
    const doIt = async () =>
      this.fetchJson(path, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${await this.accessToken()}`, accept: "application/json" },
      });
    let r = await doIt();
    if (r.status === 401) {
      this.token = undefined; // expired or revoked: one fresh token, then give up
      r = await doIt();
    }
    return r;
  }

  /** Creates one transfer order. Returns the bank's transfer id.
   *  Sandbox only: the hackathon forbids real money, so any other bank URL (except a local test fake) is refused
   *  unless TBC_ALLOW_LIVE=1. */
  async createTransfer(o: TransferOrder): Promise<string> {
    const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(this.baseUrl); // a local fake (tests) moves no money
    if (!this.isSandbox && !local && process.env.TBC_ALLOW_LIVE !== "1")
      throw new BisError(`refusing to send a transfer to ${this.baseUrl}: not the TBC sandbox (set TBC_ALLOW_LIVE=1 only for a real deployment)`, 403, "LIVE_REFUSED");
    const order = {
      transferType: "TransferWithinBank",
      transferExternalId: o.externalId,
      documentNumber: Number(String(Date.now()).slice(-8)),
      position: 1,
      debitAccount: { accountNumber: o.debitAccount, accountCurrencyCode: o.currency },
      amount: { amount: o.amount, currency: o.currency },
      description: o.description.slice(0, 140),
      additionalDescription: (o.additionalDescription ?? "").slice(0, 210) || undefined,
      creditAccount: { accountNumber: o.creditAccount, accountCurrencyCode: o.currency },
    };
    const { status, body } = await this.authed("/bab/v1/transfers/single", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ singleTransferOrders: [order] }),
    });
    if (status === 200 || status === 201 || status === 207) {
      const ok = body?.succeeded?.[0];
      const id = ok?.id ?? ok?.transferId; // docs show both names
      if (id !== undefined && id !== null) return String(id);
      const failed = body?.failed?.[0];
      const why = Array.isArray(failed?.errors) ? failed.errors.join("; ") : JSON.stringify(failed ?? body).slice(0, 300);
      throw new BisError(`TBC rejected the transfer order: ${why}`, 422, "ORDER_REJECTED");
    }
    const p = BisClient.problem(body);
    throw new BisError(`TBC transfer request failed (${status}): ${p.message || p.code || ""}`, status, p.code);
  }

  /** Our externalId → bank transfer id, or undefined if the bank never received it. */
  async findTransfer(externalId: string): Promise<string | undefined> {
    const { status, body } = await this.authed(`/bab/v1/transfers/single/${encodeURIComponent(externalId)}`);
    if (status === 404) return undefined;
    if (status === 200 && body?.transferId !== undefined) return String(body.transferId);
    const p = BisClient.problem(body);
    if (p.code === "ObjectNotFound") return undefined;
    throw new BisError(`TBC lookup failed (${status}): ${p.message || p.code || ""}`, status, p.code);
  }

  async transferStatus(transferId: string): Promise<TransferStatus> {
    const { status, body } = await this.authed(`/bab/v1/transfers/single/${encodeURIComponent(transferId)}/status`);
    if (status !== 200) {
      const p = BisClient.problem(body);
      throw new BisError(`TBC status request failed (${status}): ${p.message || p.code || ""}`, status, p.code);
    }
    const d = body?.transferData ?? {};
    const bankStatus = String(d.transferStatus ?? body?.status ?? "unknown");
    const reason = [d.failureReasonEn, d.errorDetailEN].filter(Boolean).join("; ") || undefined;
    return { transferId: String(d.transferId ?? transferId), bankStatus, state: stateOf(bankStatus), reason };
  }

  /**
   * Pays once per externalId. `maybeSent` = an earlier attempt may have reached the bank (timeout / crash):
   * then we look the transfer up by our id first and create it only if the bank never got it.
   * (Not looked up on a first attempt: TBC's mocked sandbox answers only predefined requests.)
   * Then reads the status, with a few short polls while it is still processing.
   */
  async payOnce(o: TransferOrder, opts: { maybeSent?: boolean; knownId?: string; polls?: number; onCreated?: (id: string) => void } = {}): Promise<TransferStatus> {
    let id = opts.knownId ?? (opts.maybeSent ? await this.findTransfer(o.externalId) : undefined);
    if (!id) {
      try {
        id = await this.createTransfer(o);
      } catch (e) {
        if (!(e instanceof BisError && e.code === "DUPLICATED_SINGLE_TRANSFER_REQUEST")) throw e;
        id = await this.findTransfer(o.externalId);
        if (!id) throw e;
      }
      opts.onCreated?.(id);
    }
    let st = await this.transferStatus(id);
    for (let i = 0; i < (opts.polls ?? 3) && st.state === "pending"; i++) {
      await new Promise((r) => setTimeout(r, 700));
      st = await this.transferStatus(id);
    }
    return st;
  }
}
