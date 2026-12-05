// Payment rails used by the Guard (the ONLY component that can move money).
// One interface, two rails: the Georgian bank rail and Solana Devnet USDC.

import type { Rail } from "../../../packages/shared/types.js";
import type { PaymentRail } from "./types.js";
import { tbcRail } from "./tbc.js";
import { solanaRail } from "./solana.js";

export * from "./types.js";
export const rails: Record<Rail, PaymentRail> = { tbc: tbcRail, solana: solanaRail };
