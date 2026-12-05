// Supplier platform service: REST API + MCP endpoint (/mcp) + bank webhook + simple supplier page.

import express from "express";
import { config } from "../../packages/shared/config.js";
import { http } from "../../packages/shared/http.js";
import { mountMcp } from "../../packages/shared/mcpHttp.js";
import { LineItemInput, PaymentProof } from "../../packages/shared/types.js";
import { z } from "zod";
import { buildMerchantMcp } from "./mcp.js";
import {
  MerchantError,
  completeCheckout,
  createCheckout,
  deliverOrder,
  events,
  getCheckout,
  getOrder,
  listOrders,
  listProducts,
  listSuppliers,
  logEvent,
  requestRefund,
} from "./store.js";

const app = express();
app.use(express.json());

type Handler = (req: express.Request) => unknown;
const route = (fn: Handler) => async (req: express.Request, res: express.Response) => {
  try {
    res.json(await fn(req));
  } catch (e) {
    if (e instanceof MerchantError) {
      if (e.status === 402) res.setHeader("x-payment-required", "true");
      res.status(e.status).json({ error: e.message, ...e.extra });
    } else if (e instanceof z.ZodError) {
      res.status(400).json({ error: "invalid request", issues: e.issues });
    } else {
      console.error(e);
      res.status(500).json({ error: "internal error" });
    }
  }
};

app.get("/api/suppliers", route(() => listSuppliers()));
app.get(
  "/api/products",
  route((req) => listProducts({ supplierId: req.query.supplierId as string, category: req.query.category as string })),
);
app.post(
  "/api/checkouts",
  route((req) => {
    const body = z.object({ supplierId: z.string(), items: z.array(LineItemInput).min(1) }).parse(req.body);
    return createCheckout(body.supplierId, body.items);
  }),
);
app.get("/api/checkouts/:id", route((req) => getCheckout(String(req.params.id))));
app.post(
  "/api/checkouts/:id/complete",
  route((req) => {
    const body = z.object({ payment: PaymentProof.optional() }).parse(req.body ?? {});
    return completeCheckout(String(req.params.id), body.payment);
  }),
);
app.get("/api/orders", route(() => listOrders()));
app.get("/api/orders/:id", route((req) => getOrder(String(req.params.id))));
app.post(
  "/api/orders/:id/refund",
  route((req) => requestRefund(String(req.params.id), z.object({ reason: z.string() }).parse(req.body).reason)),
);
// Demo control: simulate delivery.
app.post("/api/orders/:id/deliver", route((req) => deliverOrder(String(req.params.id), req.body?.note)));
app.get("/api/events", route(() => events.slice(-100).reverse()));

// Bank callbacks (webhooks): payment / refund status changes.
app.post("/webhooks/bank", (req, res) => {
  logEvent(`bank.${req.body?.event ?? "unknown"}`, { paymentId: req.body?.payment?.paymentId, status: req.body?.payment?.status });
  res.json({ ok: true });
});

mountMcp(app, "/mcp", buildMerchantMcp);

// Minimal supplier page (Claude B may replace it with the real dashboard).
app.get("/", (_req, res) => {
  res.type("html").send(`<!doctype html><meta charset="utf-8"><title>Ndoba Pay · Suppliers</title>
<style>body{font:14px system-ui;margin:24px;max-width:1000px}td,th{padding:4px 8px;border-bottom:1px solid #ddd;text-align:left}</style>
<h1>Supplier view (mock suppliers)</h1><h2>Orders</h2><table id=o></table><h2>Events</h2><table id=e></table>
<script>
async function load(){
 const o=await (await fetch('/api/orders')).json(), e=await (await fetch('/api/events')).json();
 document.getElementById('o').innerHTML='<tr><th>Order</th><th>Supplier</th><th>Total</th><th>Status</th><th>Payment</th></tr>'+o.map(x=>'<tr><td>'+x.id+'</td><td>'+x.supplierId+'</td><td>'+x.total+' '+x.currency+'</td><td>'+x.status+'</td><td>'+x.payment.rail+': '+x.payment.txRef+'</td></tr>').join('');
 document.getElementById('e').innerHTML=e.map(x=>'<tr><td>'+x.ts.slice(11,19)+'</td><td>'+x.type+'</td><td><code>'+JSON.stringify(x.data).replace(/</g,'&lt;')+'</code></td></tr>').join('');
}
load();setInterval(load,2000);
</script>`);
});

app.listen(config.merchantPort, async () => {
  console.log(`[merchant] suppliers API + MCP on :${config.merchantPort} (MCP at /mcp)`);
  // Register for bank webhooks (retry until the bank mock is up).
  for (let i = 0; i < 20; i++) {
    try {
      await http(`${config.bankUrl}/v1/webhooks`, { body: { url: `${config.merchantUrl}/webhooks/bank` } });
      console.log("[merchant] registered bank webhook");
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  console.warn("[merchant] could not register bank webhook");
});
