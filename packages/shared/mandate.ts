// AP2-style mandate signing with ed25519 (node:crypto, no extra dependency).
// In production the owner signs on their own device (passkey/wallet). In this demo the
// owner's key is generated locally and used by the owner dashboard. See README "Real vs mock".

import { generateKeyPairSync, createPrivateKey, createPublicKey, sign, verify, KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Mandate, SignedMandate } from "./types.js";

/** Deterministic JSON: object keys sorted, so the same mandate always gives the same bytes. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function loadOrCreateOwnerKey(dir: string): { privateKey: KeyObject; publicKeyPem: string } {
  const file = join(dir, "owner-ed25519.pem");
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }) as string, { mode: 0o600 });
  }
  const privateKey = createPrivateKey(readFileSync(file, "utf8"));
  const publicKeyPem = createPublicKey(privateKey).export({ type: "spki", format: "pem" }) as string;
  return { privateKey, publicKeyPem };
}

export function signMandate(mandate: Mandate, privateKey: KeyObject, publicKeyPem: string): SignedMandate {
  const signature = sign(null, Buffer.from(canonicalJson(mandate)), privateKey).toString("base64");
  return { mandate, publicKey: publicKeyPem, signature };
}

export function verifyMandate(signed: SignedMandate, trustedPublicKeyPem: string): boolean {
  // The signature must be valid AND made by the key we trust (the owner's), not any key in the payload.
  if (signed.publicKey.trim() !== trustedPublicKeyPem.trim()) return false;
  try {
    return verify(
      null,
      Buffer.from(canonicalJson(signed.mandate)),
      createPublicKey(trustedPublicKeyPem),
      Buffer.from(signed.signature, "base64"),
    );
  } catch {
    return false;
  }
}
