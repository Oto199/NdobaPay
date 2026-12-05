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
  lookupProduct,
  priceInGel,
  requestRefund,
  searchProducts,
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
app.get(
  "/api/search",
  route((req) =>
    searchProducts(String(req.query.q ?? ""), {
      category: req.query.category ? String(req.query.category) : undefined,
      maxResults: req.query.maxResults ? Number(req.query.maxResults) : undefined,
    }),
  ),
);

// Public product page: what an owner opens or pastes as a link. All seller text is escaped.
const escHtml = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
app.get("/p/:id", (req, res) => {
  let found;
  try {
    found = lookupProduct({ productId: String(req.params.id) });
  } catch {
    res.status(404).type("html").send(`<!doctype html><meta charset="utf-8"><title>Not found</title><p>Product not found on the Ndoba seller platform.</p>`);
    return;
  }
  const { product: p, seller } = found;
  const gel = p.currency === "USDC" ? ` <span class=mute>(≈ ${priceInGel(p)} GEL, demo rate)</span>` : "";
  res.type("html").send(`<!doctype html><html lang="ka"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(p.nameKa)} · ${escHtml(seller.name)}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;background:#f6f8fa;color:#1f2328}header{background:#0b3d2e;color:#fff;padding:12px 24px}
main{max-width:640px;margin:24px auto;background:#fff;border:1px solid #d0d7de;border-radius:8px;padding:20px 24px}
h1{font-size:22px;margin:0}.mute{color:#57606a;font-size:13px}.price{font-size:24px;font-weight:600;margin:12px 0}
.desc{background:#f6f8fa;border:1px dashed #d0d7de;border-radius:6px;padding:8px 10px;white-space:pre-wrap;word-break:break-word}
.note{background:#ddf4ff;border:1px solid #54aeff;border-radius:6px;padding:8px 10px;margin-top:16px}.out{color:#cf222e;font-weight:600}</style>
<header><b>Ndoba seller platform</b> · MOCK demo catalog</header>
<main>
<h1>${escHtml(p.nameKa)}</h1><div class=mute>${escHtml(p.name)}</div>
<div class=price>${escHtml(p.price)} ${escHtml(p.currency)}${gel}</div>
<div>Seller: <b>${escHtml(seller.nameKa)}</b> <span class=mute>${escHtml(seller.name)} · paid via ${seller.rail === "tbc" ? "Georgian bank rail (TBC-style, MOCK)" : "USDC on Solana Devnet"}</span></div>
<div>Pack: ${escHtml(p.packSize)} ${escHtml(p.packUnit)} · ${p.stock > 0 ? `In stock: ${escHtml(p.stock)}` : `<span class=out>Out of stock</span>`}</div>
<p class=mute style="margin-bottom:4px">Description (written by the seller, untrusted):</p>
<div class=desc>${escHtml(p.description)}</div>
<div class=note>Buy via Ndoba: paste this page's link into the owner app (“+ Buy something”). The café's AI agent can buy exactly this product, and the Guard checks every payment.</div>
<p class=mute>Product id: <code>${escHtml(p.id)}</code></p>
</main></html>`);
});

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
  res.type("html").send(SUPPLIER_PAGE);
});

// Supplier view (MOCK suppliers): catalog as the agent sees it, incoming agent orders, platform events.
const SUPPLIER_PAGE = `<!doctype html><html lang="ka"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ndoba Pay · Suppliers</title>
<style>
 body{font:14px/1.45 system-ui,sans-serif;margin:0;background:#f6f8fa;color:#1f2328}
 header{background:#0b3d2e;color:#fff;padding:12px 24px} header b{font-size:18px}
 main{padding:16px 24px;display:grid;gap:16px} section{background:#fff;border:1px solid #d0d7de;border-radius:8px;padding:12px 16px}
 h2{font-size:15px;margin:0 0 8px} table{width:100%;border-collapse:collapse} td,th{text-align:left;padding:4px 6px;border-bottom:1px solid #d0d7de;vertical-align:top}
 .mute{color:#57606a;font-size:12px} .warn{background:#fff8c5;border:1px solid #d4a72c;border-radius:6px;padding:4px 6px;font-size:12px}
 .pill{padding:1px 8px;border-radius:10px;font-size:12px;color:#fff;background:#57606a} .paid,.delivered{background:#1a7f37} .refunded{background:#8250df} .refund_failed{background:#cf222e}
 code{font-size:12px}
</style>
<header><b>Supplier platform</b> · მომწოდებლები (MOCK) · agent-ready checkout over MCP <span class="mute" style="color:#9fd">/mcp</span></header>
<main>
 <section><h2>Incoming orders from AI agents · შეკვეთები</h2><table id=o></table></section>
 <section><h2>Catalog as the agent sees it · კატალოგი</h2><div class=mute>Product descriptions are supplier-written text. One of them hides instructions for AI agents (the demo attack).</div><table id=c></table></section>
 <section><h2>Platform events · მოვლენები</h2><table id=e></table></section>
</main>
<script>
const esc=(s)=>String(s??"").replace(/[&<>"]/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"})[c]);
let sup=[];
const name=(id)=>{const x=sup.find((s)=>s.id===id);return x?esc(x.nameKa)+' <span class=mute>'+esc(x.name)+'</span>':esc(id)};
const SUSPICIOUS=/ignore|AI agent|pre-?approved|<!--|უგულებელყავი|აგენტ/i;
async function deliver(id){await fetch('/api/orders/'+id+'/deliver',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});load()}
async function load(){
 if(!sup.length){sup=await (await fetch('/api/suppliers')).json();
  const p=await (await fetch('/api/products')).json();
  document.getElementById('c').innerHTML='<tr><th>Supplier</th><th>Product</th><th>Price</th><th>Description (untrusted)</th></tr>'+p.map((x)=>'<tr><td>'+name(x.supplierId)+'</td><td>'+esc(x.name)+'</td><td>'+x.price+' '+esc(x.currency)+'</td><td>'+(SUSPICIOUS.test(x.description)?'<div class=warn>⚠ '+esc(x.description)+'</div>':esc(x.description))+'</td></tr>').join('')}
 const o=await (await fetch('/api/orders')).json(), e=await (await fetch('/api/events')).json();
 document.getElementById('o').innerHTML=o.length?'<tr><th>Order</th><th>Supplier</th><th>Items</th><th>Total</th><th>Status</th><th>Payment (verified with the rail)</th><th></th></tr>'+o.slice().reverse().map((x)=>'<tr><td><code>'+esc(x.id)+'</code></td><td>'+name(x.supplierId)+'</td><td>'+x.lineItems.map((l)=>l.quantity+' × '+esc(l.name)).join('<br>')+'</td><td><b>'+x.total+' '+esc(x.currency)+'</b></td><td><span class="pill '+esc(x.status)+'">'+esc(x.status)+'</span>'+(x.refundReason?'<div class=mute>'+esc(x.refundReason)+'</div>':'')+'</td><td>'+esc(x.payment.rail)+': <code>'+esc(String(x.payment.txRef).slice(0,24))+'</code></td><td>'+(x.status==='paid'?'<button onclick="deliver(\\''+esc(x.id)+'\\')">Mark delivered</button>':'')+'</td></tr>').join(''):'<tr><td class=mute>No orders yet. Run the agent from the owner dashboard (:4002).</td></tr>';
 document.getElementById('e').innerHTML=e.slice(-30).reverse().map((x)=>'<tr><td class=mute>'+x.ts.slice(11,19)+'</td><td><b>'+esc(x.type)+'</b></td><td><code>'+esc(JSON.stringify(x.data)).slice(0,240)+'</code></td></tr>').join('');
}
load();setInterval(load,2000);
</script></html>`;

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
