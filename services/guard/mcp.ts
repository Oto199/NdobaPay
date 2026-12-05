// MCP server the AI agent uses to talk to the Guard. The agent has NO payment credentials:
// to pay, it must propose here, and the Guard decides.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Currency } from "../../packages/shared/types.js";
import { agentView, getDuePurchases, getMandate, getPayment, proposePayment } from "./service.js";

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (e: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify({ error: (e as Error).message }) }], isError: true });

export function buildGuardMcp(): McpServer {
  const server = new McpServer({ name: "ndoba-guard", version: "0.1.0" });

  server.registerTool(
    "get_due_purchases",
    {
      description:
        "The owner's purchase rules that are due now (trusted): what to buy (an exact product, or words to search for), " +
        "how many items are still to buy this cycle, the price ceiling per item, preferred sellers; plus when the other rules come due.",
      inputSchema: {},
    },
    () => ok(getDuePurchases()),
  );

  server.registerTool(
    "get_mandate",
    {
      description: "The rules the owner signed: allowed categories and suppliers, approval threshold, hard cap, weekly budget (GEL).",
      inputSchema: {},
    },
    () => {
      const m = getMandate()?.mandate;
      return m ? ok(m) : fail(new Error("no mandate signed by the owner"));
    },
  );

  server.registerTool(
    "propose_payment",
    {
      description:
        "Ask the Guard to pay a supplier checkout. The Guard re-checks the checkout with the supplier and the owner's mandate. " +
        "Result status: succeeded (use paymentProof with complete_checkout), pending_approval (owner must approve; poll), blocked, or failed.",
      inputSchema: {
        agentId: z.string(),
        checkoutId: z.string(),
        supplierId: z.string(),
        claimedAmount: z.number(),
        claimedCurrency: Currency,
        reason: z.string().describe("Short explanation for the owner: why this supplier/product/quantity."),
        ruleId: z.string().optional().describe("The purchase rule this payment fulfils (from get_due_purchases). Omit only for a one-off the owner asked for: then the owner must approve."),
      },
    },
    async (args) => {
      try {
        const mandateId = getMandate()?.mandate.id ?? "none";
        return ok(agentView(await proposePayment({ ...args, mandateId })));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_payment_status",
    { description: "Status of a payment proposal (e.g. while waiting for the owner's approval).", inputSchema: { paymentId: z.string() } },
    ({ paymentId }) => {
      try {
        return ok(agentView(getPayment(paymentId)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}
