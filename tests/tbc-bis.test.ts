// TBC BIS rail against a local fake of the documented API (developers.tbcbank.ge, BIS – Transfers).
// The real sandbox is checked separately with `npm run tbc:check` once credentials are in .env.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Transfer = { id: number; externalId: string; body: any; status: string };
const bank = {
  tokens: 0,
  posts: 0,
  transfers: [] as Transfer[],
  nextStatus: "Finished",
  failNextPostAfterSaving: false, // simulates: bank got it, but our connection dropped
  rejectNext: "" as string,
};
let server: Server;
let base = "";

before(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url!, "http://x");
    if (url.pathname === "/oauth/token") {
      const ok = req.headers.authorization === `Basic ${Buffer.from("cid:secret").toString("base64")}`;
      if (!ok) return send(401, { error: "invalid_client", error_description: "ClientId is Invalid" });
      bank.tokens++;
      return send(200, { access_token: `tok${bank.tokens}`, token_type: "Bearer", scope: "bab_transfers", issued_at: 0, expires_in: 3600 });
    }
    if (!req.headers.authorization?.startsWith("Bearer tok")) return send(401, { code: "Unauthorized" });
    if (req.method === "POST" && url.pathname === "/bab/v1/transfers/single") {
      bank.posts++;
      const order = JSON.parse(raw).singleTransferOrders[0];
      if (bank.rejectNext) {
        const why = bank.rejectNext;
        bank.rejectNext = "";
        return send(207, { succeeded: [], failed: [{ position: 1, errors: [why] }] });
      }
      if (bank.transfers.some((t) => t.externalId === order.transferExternalId))
        return send(400, { code: "DUPLICATED_SINGLE_TRANSFER_REQUEST", detail: "duplicate" });
      const t = { id: 184700 + bank.transfers.length, externalId: order.transferExternalId, body: order, status: bank.nextStatus };
      bank.transfers.push(t);
      if (bank.failNextPostAfterSaving) {
        bank.failNextPostAfterSaving = false;
        return req.socket.destroy();
      }
      return send(207, { succeeded: [{ position: 1, id: t.id }], failed: [] });
    }
    const st = url.pathname.match(/^\/bab\/v1\/transfers\/single\/(\d+)\/status$/);
    if (st) {
      const t = bank.transfers.find((x) => x.id === Number(st[1]));
      if (!t) return send(404, { code: "ObjectNotFound" });
      return send(200, { status: t.status, transferData: { position: 1, transferId: String(t.id), transferStatus: t.status, failureReasonEn: t.status === "Failed" ? "Insufficient funds" : "" } });
    }
    const ext = url.pathname.match(/^\/bab\/v1\/transfers\/single\/([^/]+)$/);
    if (ext) {
      const t = bank.transfers.find((x) => x.externalId === decodeURIComponent(ext[1]));
      return t ? send(200, { transferId: t.id }) : send(404, { code: "ObjectNotFound" });
    }
    send(404, { code: "ObjectNotFound" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.TBC_API_URL = base;
  process.env.TBC_CLIENT_ID = "cid";
  process.env.TBC_CLIENT_SECRET = "secret";
  process.env.TBC_IDEMPOTENCY_FILE = join(mkdtempSync(join(tmpdir(), "tbc-")), "tbc-transfers.json");
});
after(() => server.close());

const req = (key: string, amount = 117) => ({ amount, currency: "GEL" as const, payTo: "GE00TB0000000000SUPP01", reference: `chk_${key}`, idempotencyKey: key });

test("TBC API: pays once, sends checkout id as reference, token reused", async () => {
  const { tbcRail } = await import("../services/guard/rails/tbc.js");
  assert.equal(tbcRail.network, "tbc"); // local fake URL = not the sandbox host
  const r = await tbcRail.pay(req("k1"));
  assert.match(r.txRef, /^tbcbis:\d+$/);
  const sent = bank.transfers.at(-1)!.body;
  assert.equal(sent.transferType, "TransferWithinBank");
  assert.equal(sent.transferExternalId, "k1");
  assert.equal(sent.amount.amount, 117);
  assert.equal(sent.creditAccount.accountNumber, "GE00TB0000000000SUPP01");
  assert.match(sent.description, /chk_k1/);
  await tbcRail.pay(req("k1b"));
  assert.equal(bank.tokens, 1, "token cached between payments");
});

test("TBC API: retry with the same key never pays twice", async () => {
  const { tbcRail } = await import("../services/guard/rails/tbc.js");
  const first = await tbcRail.pay(req("k2"));
  const posts = bank.posts;
  const again = await tbcRail.pay(req("k2"));
  assert.equal(again.txRef, first.txRef);
  assert.equal(bank.posts, posts, "no second transfer order");
});

test("TBC API: connection lost after the bank saved it → retry finds it by our id", async () => {
  const { tbcRail } = await import("../services/guard/rails/tbc.js");
  const { RailError } = await import("../services/guard/rails/types.js");
  bank.failNextPostAfterSaving = true;
  await assert.rejects(tbcRail.pay(req("k3")), (e: unknown) => e instanceof RailError && e.retryable);
  const r = await tbcRail.pay(req("k3"));
  assert.equal(bank.transfers.filter((t) => t.externalId === "k3").length, 1);
  assert.equal(r.txRef, `tbcbis:${bank.transfers.find((t) => t.externalId === "k3")!.id}`);
});

test("TBC API: waiting for signing = retryable; failed or rejected = final", async () => {
  const { tbcRail } = await import("../services/guard/rails/tbc.js");
  const { RailError } = await import("../services/guard/rails/types.js");
  bank.nextStatus = "Waiting for certification";
  await assert.rejects(tbcRail.pay(req("k4")), (e: unknown) => e instanceof RailError && e.retryable && /Waiting for certification/.test(e.message));
  const posts = bank.posts;
  bank.transfers.find((t) => t.externalId === "k4")!.status = "Finished";
  assert.match((await tbcRail.pay(req("k4"))).txRef, /^tbcbis:/);
  assert.equal(bank.posts, posts, "retry only re-read the status");

  bank.nextStatus = "Failed";
  await assert.rejects(tbcRail.pay(req("k5")), (e: unknown) => e instanceof RailError && !e.retryable && /Insufficient funds/.test(e.message));
  bank.nextStatus = "Finished";
  bank.rejectNext = "'Amount' must not be empty.";
  await assert.rejects(tbcRail.pay(req("k6")), (e: unknown) => e instanceof RailError && !e.retryable && /Amount/.test(e.message));
});

test("TBC API: wrong credentials = final error, no payment", async () => {
  const { BisClient } = await import("../packages/shared/tbc-bis.js");
  const bad = new BisClient({ clientId: "cid", clientSecret: "wrong", baseUrl: base });
  await assert.rejects(bad.payOnce({ externalId: "x", debitAccount: "A", creditAccount: "B", amount: 1, currency: "GEL", description: "t" }), (e: any) => e.status === 401 && !e.retryable);
});
