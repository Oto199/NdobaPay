// Solana DEVNET setup for the Ndoba Pay demo (test money only, never mainnet).
//   npm run solana:setup
//
// - Creates (or reuses) two Devnet keypairs in keys/ (git-ignored):
//     keys/guard-devnet.json   the Guard: pays suppliers
//     keys/milano-devnet.json  the "Milano" supplier: receives USDC (and pays refunds back)
// - Requests a SOL airdrop for both (for fees); on rate limits, prints the web faucet instead.
// - Checks that the USDC mint exists on Devnet and shows the Guard's USDC balance.
// - Prints the lines to put in .env.
// Existing key files are never overwritten.

import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  explorerAddressUrl,
  getConnection,
  loadKeypair,
  solanaConfig,
} from "../services/guard/rails/solana.js";

const MILANO_KEYPAIR = process.env.MILANO_SOLANA_KEYPAIR || "keys/milano-devnet.json";
const AIRDROP_SOL = 1;
const LOW_SOL = 0.5;

function ensureKeypair(path: string, label: string): Keypair {
  if (existsSync(path)) {
    const kp = loadKeypair(path);
    console.log(`• ${label}: reusing ${path}`);
    return kp;
  }
  mkdirSync(dirname(path), { recursive: true });
  const kp = Keypair.generate();
  writeFileSync(path, JSON.stringify(Array.from(kp.secretKey)));
  chmodSync(path, 0o600);
  console.log(`• ${label}: created ${path}`);
  return kp;
}

async function airdropIfLow(pubkey: PublicKey, label: string) {
  const conn = getConnection();
  const before = (await conn.getBalance(pubkey)) / LAMPORTS_PER_SOL;
  if (before >= LOW_SOL) {
    console.log(`  ${label} has ${before} SOL, no airdrop needed`);
    return;
  }
  try {
    const sig = await conn.requestAirdrop(pubkey, AIRDROP_SOL * LAMPORTS_PER_SOL);
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
    await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    const after = (await conn.getBalance(pubkey)) / LAMPORTS_PER_SOL;
    console.log(`  ${label}: airdropped ${AIRDROP_SOL} SOL → balance ${after} SOL`);
  } catch (e) {
    console.log(`  ⚠ ${label}: airdrop failed (${(e as Error).message.split("\n")[0]})`);
    console.log(`    Devnet RPC airdrops are often rate-limited or closed. Get SOL here instead: https://faucet.solana.com`);
    console.log(`    Address: ${pubkey.toBase58()}`);
  }
}

async function checkMint(mintAddress: string): Promise<number | undefined> {
  const conn = getConnection();
  try {
    const info = await conn.getParsedAccountInfo(new PublicKey(mintAddress));
    const data = info.value?.data;
    if (info.value && info.value.owner.equals(TOKEN_PROGRAM_ID) && data && "parsed" in data && data.parsed.type === "mint") {
      const decimals = data.parsed.info.decimals as number;
      console.log(`• USDC mint ${mintAddress}: OK (SPL token mint on Devnet, ${decimals} decimals)`);
      return decimals;
    }
    console.log(`  ⚠ ${mintAddress} is not an SPL token mint on this cluster. Check USDC_DEVNET_MINT.`);
  } catch (e) {
    console.log(`  ⚠ could not check the USDC mint: ${(e as Error).message}`);
  }
  return undefined;
}

async function main() {
  const cfg = solanaConfig();
  console.log(`Solana RPC: ${cfg.rpcUrl}\n`);
  if (/mainnet/i.test(cfg.rpcUrl)) throw new Error("Refusing to run against mainnet. Devnet only.");

  const guard = ensureKeypair(cfg.keypairPath, "Guard (payer)");
  const milano = ensureKeypair(MILANO_KEYPAIR, "Milano supplier");
  console.log();

  console.log("SOL for fees:");
  await airdropIfLow(guard.publicKey, "Guard");
  await airdropIfLow(milano.publicKey, "Milano");
  console.log();

  const decimals = await checkMint(cfg.mint);
  const guardAta = getAssociatedTokenAddressSync(new PublicKey(cfg.mint), guard.publicKey);
  const bal = await getConnection()
    .getTokenAccountBalance(guardAta)
    .then((b) => b.value.uiAmountString ?? "0")
    .catch(() => "0 (no USDC account yet)");
  console.log(`• Guard USDC balance: ${bal}`);
  if (decimals !== undefined && (bal === "0" || bal.startsWith("0 "))) {
    console.log(`\nTo get Devnet USDC for the Guard:`);
    console.log(`  1. Open https://faucet.circle.com`);
    console.log(`  2. Choose USDC and the "Solana Devnet" network`);
    console.log(`  3. Paste the Guard address: ${guard.publicKey.toBase58()}`);
    console.log(`  (Test tokens only. Then run this script again to see the balance.)`);
  }

  console.log(`\nAddresses:`);
  console.log(`  Guard   ${guard.publicKey.toBase58()}  ${explorerAddressUrl(guard.publicKey.toBase58())}`);
  console.log(`  Milano  ${milano.publicKey.toBase58()}  ${explorerAddressUrl(milano.publicKey.toBase58())}`);

  console.log(`\nAdd to .env (git-ignored):`);
  console.log(`MILANO_SOLANA_ADDRESS=${milano.publicKey.toBase58()}`);
  console.log(`GUARD_SOLANA_KEYPAIR=${cfg.keypairPath}`);
  console.log(`USDC_DEVNET_MINT=${cfg.mint}`);
}

main().catch((e) => {
  console.error(`✗ ${(e as Error).message}`);
  process.exit(1);
});
