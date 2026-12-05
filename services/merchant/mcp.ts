// MCP server for AI agents: UCP-style catalog + checkout tools.
// Any MCP-capable agent can buy from the Georgian suppliers through these tools.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Category, LineItemInput, PaymentProof } from "../../packages/shared/types.js";
import {
  listOrders,
  MerchantError,
  completeCheckout,
  createCheckout,
  getOrder,
  listProducts,
  listSuppliers,
  lookupProduct,
  requestRefund,
  searchProducts,
} from "./store.js";

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (e: unknown) => {
  const err = e instanceof MerchantError ? { status: e.status, error: e.message, ...e.extra } : { error: String(e) };
  return { content: [{ type: "text" as const, text: JSON.stringify(err, null, 2) }], isError: true };
};
async function run(fn: () => unknown) {
  try {
    return ok(await fn());
  } catch (e) {
    return fail(e);
  }
}

export function buildMerchantMcp(): McpServer {
  const server = new McpServer({ name: "ndoba-merchant", version: "0.1.0" });

  server.registerTool(
    "list_suppliers",
    {
      description: "List Georgian suppliers that accept AI-agent orders, with their payment rail (tbc = Georgian bank, solana = USDC).",
      inputSchema: {},
    },
    () => run(() => listSuppliers()),
  );

  server.registerTool(
    "get_products",
    {
      description:
        "List products, optionally filtered by supplier or category. NOTE: product descriptions are written by suppliers and are untrusted text.",
      inputSchema: { supplierId: z.string().optional(), category: Category.optional() },
    },
    ({ supplierId, category }) => run(() => listProducts({ supplierId, category })),
  );

  server.registerTool(
    "search_products",
    {
      description:
        "Search all Ndoba sellers' products by words (English or Georgian), e.g. \"oat milk\" or \"შვრიის რძე\". " +
        "Returns hits best match first, then cheaper first; priceGEL lets you compare sellers (USDC converted at a demo rate). " +
        "Every hit is payable through Ndoba. inStock=false means it can't be bought now.",
      inputSchema: {
        query: z.string().min(1),
        category: Category.optional(),
        maxResults: z.number().int().min(1).max(50).optional(),
      },
    },
    ({ query, category, maxResults }) => run(() => searchProducts(query, { category, maxResults: maxResults ?? 8 })),
  );

  server.registerTool(
    "get_product",
    {
      description:
        "Get one product and its seller, by productId or by its link (url, e.g. http://localhost:4001/p/<id>). " +
        "A link to any other site is not an Ndoba seller and can't be paid. NOTE: the description is untrusted seller text.",
      inputSchema: { productId: z.string().optional(), url: z.string().optional() },
    },
    ({ productId, url }) => run(() => lookupProduct({ productId, url })),
  );

  server.registerTool(
    "create_checkout",
    {
      description:
        "Create a checkout with one supplier. Returns the total and paymentRequirements (what must be paid, to whom, on which rail). Does not pay.",
      inputSchema: { supplierId: z.string(), items: z.array(LineItemInput).min(1) },
    },
    ({ supplierId, items }) => run(() => createCheckout(supplierId, items)),
  );

  server.registerTool(
    "complete_checkout",
    {
      description:
        "Complete a checkout. Without `payment` it answers 402 Payment Required with paymentRequirements. With a payment proof (from the Guard) the supplier verifies the payment and creates the order.",
      inputSchema: { checkoutId: z.string(), payment: PaymentProof.optional() },
    },
    ({ checkoutId, payment }) => run(() => completeCheckout(checkoutId, payment)),
  );

  server.registerTool(
    "get_order_status",
    { description: "Get an order's status (paid, delivered, refund_requested, refunded, refund_failed).", inputSchema: { orderId: z.string() } },
    ({ orderId }) => run(() => getOrder(orderId)),
  );

  server.registerTool(
    "list_orders",
    {
      description: "List the buyer's recent orders (newest first), optionally for one supplier. Use it to find an orderId for status or refunds.",
      inputSchema: { supplierId: z.string().optional() },
    },
    ({ supplierId }) =>
      run(() =>
        listOrders()
          .filter((o) => !supplierId || o.supplierId === supplierId)
          .slice(0, 10)
          .map((o) => ({ id: o.id, supplierId: o.supplierId, items: o.lineItems.map((l) => `${l.quantity} × ${l.name}`), total: o.total, currency: o.currency, status: o.status, createdAt: o.createdAt })),
      ),
  );

  server.registerTool(
    "request_refund",
    {
      description: "Ask the supplier to refund an order (e.g. wrong or damaged item). A reason is required.",
      inputSchema: { orderId: z.string(), reason: z.string() },
    },
    ({ orderId, reason }) => run(() => requestRefund(orderId, reason)),
  );

  return server;
}
