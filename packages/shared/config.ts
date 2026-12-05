// Central configuration. Every value can be overridden with an environment variable.
// Ports and URLs are fixed so both workstreams (Claude A and Claude B) can rely on them.

const env = (key: string, fallback: string) => process.env[key] ?? fallback;

export const config = {
  merchantPort: Number(env("MERCHANT_PORT", "4001")),
  guardPort: Number(env("GUARD_PORT", "4002")),
  bankPort: Number(env("BANK_PORT", "4003")),

  merchantUrl: env("MERCHANT_URL", "http://localhost:4001"),
  guardUrl: env("GUARD_URL", "http://localhost:4002"),
  bankUrl: env("BANK_URL", "http://localhost:4003"),

  // DEMO CONSTANT, not a live exchange rate. Used only to compare USDC orders against GEL budgets.
  usdcToGel: Number(env("DEMO_USDC_TO_GEL", "2.70")),

  // Café's account at the (mock) bank. The Guard is the only component that pays from it.
  cafeBankAccount: env("CAFE_BANK_ACCOUNT", "GE00TB0000000000CAFE01"),

  dataDir: env("DATA_DIR", "data"),
};
