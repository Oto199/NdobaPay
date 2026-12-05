// Talks to the REAL TBC Bank sandbox (BIS – Transfers). No real money: TBC's sandbox is mocked by TBC.
//   1. put TBC_CLIENT_ID / TBC_CLIENT_SECRET in .env (developers.tbcbank.ge → App → "BIS - Transfers - Test")
//   2. npm run tbc:check
// Step 2 is TBC's own documented example (must work); step 3 is a payment shaped like the Guard's.

import { BisClient, bisCredsFromEnv, SANDBOX_PAYEE, SANDBOX_PAYER } from "../packages/shared/tbc-bis.js";

async function step<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    const out = await fn();
    console.log(`✅ ${name}${out !== undefined ? ` — ${typeof out === "string" ? out : JSON.stringify(out)}` : ""}`);
    return out;
  } catch (e) {
    const err = e as Error & { status?: number; code?: string };
    console.log(`❌ ${name} — ${err.message}${err.code ? ` [${err.code}]` : ""}`);
    return undefined;
  }
}

async function main() {
  const creds = bisCredsFromEnv("TBC");
  if (!creds) {
    console.log("No TBC_CLIENT_ID / TBC_CLIENT_SECRET in .env. Get them at developers.tbcbank.ge (free developer account):");
    console.log("  Apps → new App → enable 'BIS - Transfers - Test' → Key = TBC_CLIENT_ID, Secret = TBC_CLIENT_SECRET");
    process.exit(1);
  }
  const api = new BisClient(creds);
  console.log(`TBC API: ${api.baseUrl}${api.isSandbox ? " (sandbox, mocked by TBC: no real money)" : "  ⚠ NOT the sandbox"}\n`);
  if (!api.isSandbox && process.env.TBC_ALLOW_LIVE !== "1") throw new Error("Refusing to send test transfers outside the sandbox.");

  const token = await step("1. access token (client credentials, scope bab_transfers)", async () => {
    await api.accessToken();
    return "ok";
  });
  if (!token) process.exit(1);

  const run = Date.now().toString().slice(-7);
  const docId = await step("2. TBC's documented example: TransferWithinBank 3.45 GEL", () =>
    api.createTransfer({
      externalId: `doc${run}`,
      debitAccount: SANDBOX_PAYER,
      creditAccount: SANDBOX_PAYEE,
      amount: 3.45,
      currency: "GEL",
      description: "Transfer Within Bank",
      additionalDescription: "Test transfer",
    }),
  );
  if (docId) await step("   status of that transfer", () => api.transferStatus(docId));

  const key = `gpay_check_${run}`;
  const ours = await step("3. Guard-shaped payment: 117 GEL, our id + checkout reference", () =>
    api.payOnce({
      externalId: key,
      debitAccount: SANDBOX_PAYER,
      creditAccount: SANDBOX_PAYEE,
      amount: 117,
      currency: "GEL",
      description: `Ndoba chk_check_${run}`,
      additionalDescription: "seller GE00TB0000000000SUPP01 (sandbox test account used)",
    }),
  );
  if (ours) await step("   find it again by our id (retry safety)", () => api.findTransfer(key));

  console.log(
    ours?.state === "done"
      ? "\nThe Guard can pay through the TBC sandbox: restart `npm run dev` and Georgian-seller payments use it."
      : "\nIf step 2 works but 3 doesn't, the mocked sandbox only accepts TBC's exact example requests: send this output to Claude.",
  );
}

main().catch((e) => {
  console.error(`✗ ${(e as Error).message}`);
  process.exit(1);
});
