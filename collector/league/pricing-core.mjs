// Public, offline list prices and standard-context arithmetic shared by the
// collector, BurnBoard and the headless report. Never load files or credentials here.
/**
 * Explicit alias table mapping client-specific or display model names to canonical IDs.
 */
export const MODEL_ALIASES = Object.freeze({
  "claude-opus-4-0": "claude-opus-4",
  "claude-sonnet-4-0": "claude-sonnet-4",
  "claude-haiku-4-0": "claude-haiku-4",
  "claude-opus-4.6-thinking": "claude-opus-4-6",
  "claude-opus-4-6-thinking": "claude-opus-4-6",
  "claude-sonnet-4-6-high": "claude-sonnet-4-6",
  "claude-sonnet-4.6-thinking": "claude-sonnet-4-6",
  "claude-sonnet-4.6": "claude-sonnet-4-6",
  "claude-opus-4.6": "claude-opus-4-6",
  "claude-sonnet-4.5": "claude-sonnet-4-5",
  "claude-opus-4.5": "claude-opus-4-5",
  "claude-haiku-4.5": "claude-haiku-4-5",
  "gpt-5.6": "gpt-5.6-sol",
  "gpt-daybreak-blue-latest": "gpt-5.6-sol",
  "gpt-daybreak-red-latest": "gpt-5.6-cyber",
  "kimi-for-coding": "kimi-k2.7-code",
  "kimi-for-coding-highspeed": "kimi-k2.7-code-highspeed",
  "kimi-code": "kimi-k2.7-code",
  "k3": "kimi-k3",
  "k3-256k": "kimi-k3",
  "k3.1-pro": "kimi-k3.1-pro",
  "kimi-code/k3.1-pro": "kimi-k3.1-pro",
  "k3.1-pro-highspeed": "kimi-k3.1-pro-highspeed",
  "k3.2-flash": "kimi-k3.2-flash",
  "kimi-code/k3.2-flash": "kimi-k3.2-flash",
  "big-pickle": "glm-4.7",
  "minimax-m3": "minimax/minimax-m3",
  "grok-4.7-build": "grok-4.7",
  "grok-build-latest": "grok-4.5",
  "grok-4.1-fast": "grok-4-1-fast",
  "doubao-seed-2.0-code": "seed-2-0-code-preview",
  "doubao-seed-2.0-pro": "seed-2-0-pro",
  "doubao-seed-2.0-lite": "seed-2-0-lite",
  "doubao-seed-2.0-mini": "seed-2-0-mini",
  "dola-seed-2.0-code": "seed-2-0-code-preview",
  "dola-seed-2.0-pro": "seed-2-0-pro",
  "dola-seed-2.0-lite": "seed-2-0-lite",
  "model_placeholder_m1": "gemini-2.5-flash",
  "model_placeholder_m2": "gemini-2.5-pro",
  "model_placeholder_m7": "claude-sonnet-4-6",
  "model_placeholder_m8": "claude-opus-4-6",
  "model_placeholder_m18": "gemini-3-pro",
  "model_placeholder_m19": "gemini-3-flash",
  "gemini-4-hydrogen-tiered-high": "gemini-4-hydrogen",
  "gemini-4-neon-tiered-high": "gemini-4-neon",
  "gemini-4-pro-tiered-high": "gemini-4-pro",
  "gemini-4-flash-tiered-high": "gemini-4-flash",
});

/**
 * Built-in verified baseline pricing table (USD per 1M tokens).
 * Always available offline with zero network calls.
 */
export const BASELINE_MODEL_PRICING = Object.freeze({
  // Anthropic Claude, from platform.claude.com/docs/en/about-claude/pricing.
  // From 4.6 on a long prompt costs the same per token, except with Haiku 5.5.
  "claude-fable-5-2": { provider: "anthropic", input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10, cacheWrite1h: 16 },
  "claude-mythos-5-2": { provider: "anthropic", input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10, cacheWrite1h: 16 },
  "claude-fable-5-1": { provider: "anthropic", input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5, cacheWrite1h: 20 },
  "claude-mythos-5-1": { provider: "anthropic", input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5, cacheWrite1h: 20 },
  "claude-fable-5": { provider: "anthropic", input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5, cacheWrite1h: 20 },
  "claude-mythos-5": { provider: "anthropic", input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5, cacheWrite1h: 20 },
  "claude-opus-5-6": { provider: "anthropic", input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 },
  "claude-opus-5-5": { provider: "anthropic", input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 },
  "claude-opus-5": { provider: "anthropic", input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 10 },
  "claude-opus-4-8": { provider: "anthropic", input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 10 },
  "claude-opus-4-7": { provider: "anthropic", input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 10 },
  "claude-opus-4-6": { provider: "anthropic", input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 10 },
  "claude-sonnet-5-6": { provider: "anthropic", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, cacheWrite1h: 4 },
  "claude-sonnet-5-5": { provider: "anthropic", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, cacheWrite1h: 4 },
  "claude-sonnet-5": { provider: "anthropic", input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, cacheWrite1h: 4 },
  "claude-sonnet-4-6": { provider: "anthropic", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 },
  "claude-haiku-5-5": {
    provider: "anthropic",
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    cacheWrite1h: 0.2,
    requestTiers: [{ threshold: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625, cacheWrite1h: 1 }],
  },
  "claude-opus-4-5": {
    provider: "anthropic",
    input: 5,
    output: 25,
    cacheRead: 0.5,
    cacheWrite: 6.25,
    cacheWrite1h: 10,
  },
  "claude-opus-4-1": {
    provider: "anthropic",
    input: 15,
    output: 75,
    cacheRead: 1.5,
    cacheWrite: 18.75,
    cacheWrite1h: 30,
  },
  "claude-opus-4": {
    provider: "anthropic",
    input: 15,
    output: 75,
    cacheRead: 1.5,
    cacheWrite: 18.75,
    cacheWrite1h: 30,
  },
  "claude-sonnet-4-5": {
    provider: "anthropic",
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    cacheWrite1h: 6,
    progressiveTiers: [
      { threshold: 200_000, input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5, cacheWrite1h: 12 },
    ],
  },
  "claude-sonnet-4": {
    provider: "anthropic",
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    cacheWrite1h: 6,
    progressiveTiers: [
      { threshold: 200_000, input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5, cacheWrite1h: 12 },
    ],
  },
  "claude-haiku-4-5": {
    provider: "anthropic",
    input: 1,
    output: 5,
    cacheRead: 0.1,
    cacheWrite: 1.25,
    cacheWrite1h: 2,
  },
  "claude-haiku-4": {
    provider: "anthropic",
    input: 0.8,
    output: 4,
    cacheRead: 0.08,
    cacheWrite: 1,
    cacheWrite1h: 1.6,
  },
  "claude-3-7-sonnet": {
    provider: "anthropic",
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    cacheWrite1h: 6,
  },
  "claude-3-5-sonnet": {
    provider: "anthropic",
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    cacheWrite1h: 6,
  },
  "claude-3-5-haiku": {
    provider: "anthropic",
    input: 0.8,
    output: 4,
    cacheRead: 0.08,
    cacheWrite: 1,
    cacheWrite1h: 1.6,
  },

  // OpenAI, from developers.openai.com/api/docs/pricing and its model pages, 1 January 2027.
  // From GPT-5.4 on most models cost more for the whole request above 272,000 input tokens. From GPT-5.6 on
  // writing to the cache has a price (this is the one for 30 minutes). The pro models get no discount for
  // cached input.
  // OpenAI lists no gpt-5.4-codex, gpt-5.5-codex, gpt-6, gpt-6-mini, gpt-6-codex, gpt-6.1-astra or
  // codex-auto-review, so those prices are not verified.
  "gpt-4o": { provider: "openai", input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 0 },
  "gpt-4o-mini": { provider: "openai", input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 },
  "gpt-4.1": { provider: "openai", input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
  "gpt-4.1-mini": { provider: "openai", input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0 },
  "gpt-4.1-nano": { provider: "openai", input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
  "gpt-5": { provider: "openai", input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5-mini": { provider: "openai", input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 },
  "gpt-5-nano": { provider: "openai", input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0 },
  "gpt-5-pro": { provider: "openai", input: 15, output: 120, cacheRead: 15, cacheWrite: 0 },
  "gpt-5-codex": { provider: "openai", input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5.1": { provider: "openai", input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5.1-codex": { provider: "openai", input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5.1-codex-max": { provider: "openai", input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5.1-codex-mini": { provider: "openai", input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 },
  "gpt-5.2": { provider: "openai", input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
  "gpt-5.2-codex": { provider: "openai", input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
  "gpt-5.2-pro": { provider: "openai", input: 21, output: 168, cacheRead: 21, cacheWrite: 0 },
  "gpt-5.3-codex": { provider: "openai", input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
  "gpt-5.4": {
    provider: "openai",
    input: 2.5,
    output: 15,
    cacheRead: 0.25,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 0 }],
  },
  "gpt-5.4-mini": { provider: "openai", input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0 },
  "gpt-5.4-nano": { provider: "openai", input: 0.2, output: 1.25, cacheRead: 0.02, cacheWrite: 0 },
  "gpt-5.4-codex": {
    provider: "openai",
    input: 2.5,
    output: 15,
    cacheRead: 0.25,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 0 }],
  },
  "gpt-5.4-pro": {
    provider: "openai",
    input: 30,
    output: 180,
    cacheRead: 30,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 60, output: 270, cacheRead: 60, cacheWrite: 0 }],
  },
  "gpt-5.5": {
    provider: "openai",
    input: 5,
    output: 30,
    cacheRead: 0.5,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 10, output: 45, cacheRead: 1, cacheWrite: 0 }],
  },
  "gpt-5.5-codex": {
    provider: "openai",
    input: 2.5,
    output: 15,
    cacheRead: 0.25,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 0 }],
  },
  "gpt-5.5-pro": {
    provider: "openai",
    input: 30,
    output: 180,
    cacheRead: 30,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 60, output: 270, cacheRead: 60, cacheWrite: 0 }],
  },
  "gpt-5.5-cyber-preview": { provider: "openai", input: 12.5, output: 75, cacheRead: 1.25, cacheWrite: 0 },
  "gpt-5.6-sol": {
    provider: "openai",
    input: 5,
    output: 30,
    cacheRead: 0.5,
    cacheWrite: 6.25,
    requestTiers: [{ threshold: 272_000, input: 10, output: 45, cacheRead: 1, cacheWrite: 12.5 }],
  },
  "gpt-5.6-terra": {
    provider: "openai",
    input: 2,
    output: 12,
    cacheRead: 0.2,
    cacheWrite: 2.5,
    requestTiers: [{ threshold: 272_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 5 }],
  },
  "gpt-5.6-luna": {
    provider: "openai",
    input: 0.2,
    output: 1.2,
    cacheRead: 0.02,
    cacheWrite: 0.25,
    requestTiers: [{ threshold: 272_000, input: 0.4, output: 1.8, cacheRead: 0.04, cacheWrite: 0.5 }],
  },
  "gpt-5.6-cyber": { provider: "openai", input: 12.5, output: 75, cacheRead: 1.25, cacheWrite: 15.625 },
  "gpt-6": {
    provider: "openai",
    input: 3,
    output: 18,
    cacheRead: 0.3,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 6, output: 27, cacheRead: 0.6, cacheWrite: 0 }],
  },
  "gpt-6-mini": { provider: "openai", input: 0.6, output: 3.6, cacheRead: 0.06, cacheWrite: 0 },
  "gpt-6-astra": {
    provider: "openai",
    input: 10,
    output: 50,
    cacheRead: 1,
    cacheWrite: 12.5,
    requestTiers: [{ threshold: 272_000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }],
  },
  "gpt-6-sol": {
    provider: "openai",
    input: 2,
    output: 10,
    cacheRead: 0.2,
    cacheWrite: 2.5,
    requestTiers: [{ threshold: 272_000, input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 }],
  },
  "gpt-6-luna": {
    provider: "openai",
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    requestTiers: [{ threshold: 272_000, input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }],
  },
  "gpt-6-rosalind": {
    provider: "openai",
    input: 10,
    output: 50,
    cacheRead: 1,
    cacheWrite: 12.5,
    requestTiers: [{ threshold: 272_000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }],
  },
  "gpt-6-cyber": {
    provider: "openai",
    input: 20,
    output: 100,
    cacheRead: 2,
    cacheWrite: 25,
    requestTiers: [{ threshold: 272_000, input: 40, output: 150, cacheRead: 4, cacheWrite: 50 }],
  },
  "gpt-6.1-sol": {
    provider: "openai",
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    requestTiers: [{ threshold: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
  },
  "gpt-6.1-terra": {
    provider: "openai",
    input: 1,
    output: 5,
    cacheRead: 0.05,
    cacheWrite: 1.25,
    requestTiers: [{ threshold: 272_000, input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 }],
  },
  "gpt-6.2-sol": {
    provider: "openai",
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    requestTiers: [{ threshold: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
  },
  "gpt-6.1-astra": {
    provider: "openai",
    input: 2.5,
    output: 15,
    cacheRead: 0.25,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 0 }],
  },
  "gpt-6.2-astra": {
    provider: "openai",
    input: 8,
    output: 40,
    cacheRead: 0.4,
    cacheWrite: 10,
    requestTiers: [{ threshold: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
  },
  "gpt-6.2-cyber": {
    provider: "openai",
    input: 40,
    output: 200,
    cacheRead: 2,
    cacheWrite: 50,
    requestTiers: [{ threshold: 272_000, input: 80, output: 300, cacheRead: 4, cacheWrite: 100 }],
  },
  "gpt-6.3-astra": {
    provider: "openai",
    input: 8,
    output: 40,
    cacheRead: 0.4,
    cacheWrite: 10,
    requestTiers: [{ threshold: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
  },
  "codex-auto-review": { provider: "openai", input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
  "gpt-6-codex": {
    provider: "openai",
    input: 3,
    output: 18,
    cacheRead: 0.3,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 6, output: 27, cacheRead: 0.6, cacheWrite: 0 }],
  },
  o3: { provider: "openai", input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
  "o3-mini": { provider: "openai", input: 1.1, output: 4.4, cacheRead: 0.55, cacheWrite: 0 },
  "o3-pro": { provider: "openai", input: 20, output: 80, cacheRead: 20, cacheWrite: 0 },
  "o4-mini": { provider: "openai", input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0 },
  "codex-mini-latest": { provider: "openai", input: 1.5, output: 6, cacheRead: 0.375, cacheWrite: 0 },

  // From here on: where a vendor lists no price for writing to the cache, those tokens cost what input does.

  // Google Gemini, from ai.google.dev/gemini-api/docs/pricing, 1 January 2027; models no longer on it
  // from archived copies. From 12 January 2027 writing to the cache of a Gemini 4 model (Helium is one)
  // costs a quarter more than input.
  // Google lists no gemini-3-flash-lite, gemini-4-pro, gemini-4-flash or gemini-4-flash-lite, so those
  // prices are not verified.
  "gemini-2.5-pro": {
    provider: "google",
    input: 1.25,
    output: 10,
    cacheRead: 0.125,
    cacheWrite: 1.25,
    requestTiers: [{ threshold: 200_000, input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 2.5 }],
  },
  "gemini-2.5-flash": { provider: "google", input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 },
  "gemini-2.5-flash-lite": { provider: "google", input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 },
  "gemini-3-pro": {
    provider: "google",
    input: 2,
    output: 12,
    cacheRead: 0.2,
    cacheWrite: 2,
    requestTiers: [{ threshold: 200_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 4 }],
  },
  "gemini-3-pro-preview": {
    provider: "google",
    input: 2,
    output: 12,
    cacheRead: 0.2,
    cacheWrite: 2,
    requestTiers: [{ threshold: 200_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 4 }],
  },
  "gemini-3-flash": { provider: "google", input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.5 },
  "gemini-3-flash-preview": { provider: "google", input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.5 },
  "gemini-3-flash-lite": { provider: "google", input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
  "gemini-3.1-pro": {
    provider: "google",
    input: 2,
    output: 12,
    cacheRead: 0.2,
    cacheWrite: 2,
    requestTiers: [{ threshold: 200_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 4 }],
  },
  "gemini-3.1-pro-preview": {
    provider: "google",
    input: 2,
    output: 12,
    cacheRead: 0.2,
    cacheWrite: 2,
    requestTiers: [{ threshold: 200_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 4 }],
  },
  "gemini-3.1-flash-lite": { provider: "google", input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0.25 },
  "gemini-3.5-flash": { provider: "google", input: 1.5, output: 9, cacheRead: 0.15, cacheWrite: 1.5 },
  "gemini-3.5-flash-lite": { provider: "google", input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 },
  "gemini-3.6-flash": { provider: "google", input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 1.5 },
  "gemini-3.7-flash": { provider: "google", input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 1.5 },
  "gemini-3.8-flash": { provider: "google", input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 1.5 },
  "gemini-4-pro": {
    provider: "google",
    input: 2.5,
    output: 15,
    cacheRead: 0.25,
    cacheWrite: 0,
    requestTiers: [{ threshold: 200_000, input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 0 }],
  },
  "gemini-4-flash": { provider: "google", input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0 },
  "gemini-4-flash-lite": { provider: "google", input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
  "gemini-4-argon": { provider: "google", input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4 },
  "gemini-4-neon": { provider: "google", input: 3, output: 15, cacheRead: 0.15, cacheWrite: 3 },
  "gemini-4-carbon": { provider: "google", input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4 },
  "gemini-helium": { provider: "google", input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 },
  "gemini-4-helium": { provider: "google", input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 },
  "gemini-4-hydrogen": { provider: "google", input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 },

  // Moonshot Kimi, from platform.kimi.ai/docs/pricing/chat, 1 January 2027; K2 and K2.5 from archived
  // copies of it. Only the K3 models have a price for writing to the cache: for 5 minutes and for 1 hour.
  "kimi-k2": { provider: "moonshot", input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6 },
  "kimi-k2-0711-preview": { provider: "moonshot", input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6 },
  "kimi-k2-0905-preview": { provider: "moonshot", input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6 },
  "kimi-k2-turbo-preview": { provider: "moonshot", input: 1.15, output: 8, cacheRead: 0.15, cacheWrite: 1.15 },
  "kimi-k2-thinking": { provider: "moonshot", input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6 },
  "kimi-k2-thinking-turbo": { provider: "moonshot", input: 1.15, output: 8, cacheRead: 0.15, cacheWrite: 1.15 },
  "kimi-k2.5": { provider: "moonshot", input: 0.6, output: 3, cacheRead: 0.1, cacheWrite: 0.6 },
  "kimi-k2.6": { provider: "moonshot", input: 0.95, output: 4, cacheRead: 0.16, cacheWrite: 0.95 },
  "kimi-k2.7-code": { provider: "moonshot", input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0.95 },
  "kimi-k2.7-code-highspeed": { provider: "moonshot", input: 1.9, output: 8, cacheRead: 0.38, cacheWrite: 1.9 },
  "kimi-k3": { provider: "moonshot", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3, cacheWrite1h: 6 },
  "kimi-k3.1-pro": { provider: "moonshot", input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2, cacheWrite1h: 4 },
  "kimi-k3.1-pro-highspeed": { provider: "moonshot", input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4, cacheWrite1h: 8 },
  "kimi-k3.2-flash": { provider: "moonshot", input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3, cacheWrite1h: 0.6 },

  // DeepSeek, from api-docs.deepseek.com/quick_start/pricing, 1 January 2027; models before V4 from
  // archived copies of it. For V4 this is the off-peak price. On working days from 1:00 to 4:00 and
  // from 6:00 to 10:00 UTC it is twice as high.
  "deepseek-chat": { provider: "deepseek", input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0.28 },
  "deepseek-reasoner": { provider: "deepseek", input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0.28 },
  "deepseek-v3": { provider: "deepseek", input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 },
  "deepseek-v3.1": { provider: "deepseek", input: 0.56, output: 1.68, cacheRead: 0.07, cacheWrite: 0.56 },
  "deepseek-v3.2": { provider: "deepseek", input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0.28 },
  "deepseek-r1": { provider: "deepseek", input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 },
  "deepseek-flash": { provider: "deepseek", input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 },
  "deepseek-v4-flash": { provider: "deepseek", input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 },
  "deepseek-v4.1-flash": { provider: "deepseek", input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 },
  "deepseek-v4-pro": { provider: "deepseek", input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite: 0.66 },

  // Z.ai GLM, from docs.z.ai/guides/overview/pricing, 1 January 2027; the two turbo models from an archived
  // copy. Three Flash models are free.
  "glm-4.5": { provider: "zai", input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0.6 },
  "glm-4.5-x": { provider: "zai", input: 2.2, output: 8.9, cacheRead: 0.45, cacheWrite: 2.2 },
  "glm-4.5-air": { provider: "zai", input: 0.2, output: 1.1, cacheRead: 0.03, cacheWrite: 0.2 },
  "glm-4.5-airx": { provider: "zai", input: 1.1, output: 4.5, cacheRead: 0.22, cacheWrite: 1.1 },
  "glm-4.5-flash": { provider: "zai", input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  "glm-4.5v": { provider: "zai", input: 0.6, output: 1.8, cacheRead: 0.11, cacheWrite: 0.6 },
  "glm-4.6": { provider: "zai", input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0.6 },
  "glm-4.6v": { provider: "zai", input: 0.3, output: 0.9, cacheRead: 0.05, cacheWrite: 0.3 },
  "glm-4.6v-flash": { provider: "zai", input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  "glm-4.6v-flashx": { provider: "zai", input: 0.04, output: 0.4, cacheRead: 0.004, cacheWrite: 0.04 },
  "glm-4.7": { provider: "zai", input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0.6 },
  "glm-4.7-flash": { provider: "zai", input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  "glm-4.7-flashx": { provider: "zai", input: 0.07, output: 0.4, cacheRead: 0.01, cacheWrite: 0.07 },
  "glm-5": { provider: "zai", input: 1, output: 3.2, cacheRead: 0.2, cacheWrite: 1 },
  "glm-5-turbo": { provider: "zai", input: 1.2, output: 4, cacheRead: 0.24, cacheWrite: 1.2 },
  "glm-5v-turbo": { provider: "zai", input: 1.2, output: 4, cacheRead: 0.24, cacheWrite: 1.2 },
  "glm-5.1": { provider: "zai", input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4 },
  "glm-5.2": { provider: "zai", input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4 },
  "glm-5.3": { provider: "zai", input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4 },
  "glm-5.3-flash": { provider: "zai", input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0.15 },
  "glm-5.3-flashx": { provider: "zai", input: 0.37, output: 1.25, cacheRead: 0.075, cacheWrite: 0.37 },
  "glm-5.4": { provider: "zai", input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4 },

  // MiniMax, from platform.minimax.io/docs/pricing/overview, 1 January 2027; M2 to M2.7 from archived copies.
  "minimax-m2": { provider: "minimax", input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375 },
  "minimax-m2.1": { provider: "minimax", input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375 },
  "minimax-m2.1-lightning": { provider: "minimax", input: 0.3, output: 2.4, cacheRead: 0.03, cacheWrite: 0.375 },
  "minimax-m2.1-highspeed": { provider: "minimax", input: 0.6, output: 2.4, cacheRead: 0.03, cacheWrite: 0.375 },
  "minimax-m2.5": { provider: "minimax", input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375 },
  "minimax-m2.5-lightning": { provider: "minimax", input: 0.3, output: 2.4, cacheRead: 0.03, cacheWrite: 0.375 },
  "minimax-m2.5-highspeed": { provider: "minimax", input: 0.6, output: 2.4, cacheRead: 0.03, cacheWrite: 0.375 },
  "minimax-m2.7": { provider: "minimax", input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.375 },
  "minimax-m2.7-highspeed": { provider: "minimax", input: 0.6, output: 2.4, cacheRead: 0.06, cacheWrite: 0.375 },
  "minimax/minimax-m3": {
    provider: "minimax",
    input: 0.3,
    output: 1.2,
    cacheRead: 0.06,
    cacheWrite: 0.3,
    requestTiers: [{ threshold: 512_000, input: 0.6, output: 2.4, cacheRead: 0.12, cacheWrite: 0.6 }],
  },
  "minimax-m3.1-flash": { provider: "minimax", input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0.15 },
  "minimax-m4": { provider: "minimax", input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0.8 },
  "minimax-m4-highspeed": { provider: "minimax", input: 1.6, output: 6.2, cacheRead: 0.1, cacheWrite: 1.6 },

  // Alibaba Qwen outside China, from alibabacloud.com/help/en/model-studio/model-pricing and the model
  // pages of qwencloud.com, 1 January 2027; the Qwen3 models except qwen3-coder-flash from archived copies.
  // A longer prompt puts the whole request on the next step. Cache prices are those of the explicit cache;
  // qwen3-coder-next and the open Qwen3 models get no discount for cached input. qwen3-coder is no name of
  // Alibaba's and qwq-32b has no price outside China, so those two are not verified.
  "qwen3-coder": {
    provider: "qwen",
    input: 0.3,
    output: 1.2,
    cacheRead: 0.06,
    cacheWrite: 0,
    progressiveTiers: [{ threshold: 128_000, input: 0.6, output: 2.4, cacheRead: 0.12, cacheWrite: 0 }],
  },
  "qwen3-coder-plus": {
    provider: "qwen",
    input: 1,
    output: 5,
    cacheRead: 0.1,
    cacheWrite: 1.25,
    requestTiers: [
      { threshold: 32_000, input: 1.8, output: 9, cacheRead: 0.18, cacheWrite: 2.25 },
      { threshold: 128_000, input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      { threshold: 256_000, input: 6, output: 60, cacheRead: 0.6, cacheWrite: 7.5 },
    ],
  },
  "qwen3-coder-flash": {
    provider: "qwen",
    input: 0.3,
    output: 1.5,
    cacheRead: 0.03,
    cacheWrite: 0.375,
    requestTiers: [
      { threshold: 32_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
      { threshold: 128_000, input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
      { threshold: 256_000, input: 1.6, output: 9.6, cacheRead: 0.16, cacheWrite: 2 },
    ],
  },
  "qwen3-coder-next": {
    provider: "qwen",
    input: 0.3,
    output: 1.5,
    cacheRead: 0.3,
    cacheWrite: 0.3,
    requestTiers: [
      { threshold: 32_000, input: 0.5, output: 2.5, cacheRead: 0.5, cacheWrite: 0.5 },
      { threshold: 128_000, input: 0.8, output: 4, cacheRead: 0.8, cacheWrite: 0.8 },
    ],
  },
  "qwen3-coder-480b-a35b-instruct": {
    provider: "qwen",
    input: 1.5,
    output: 7.5,
    cacheRead: 1.5,
    cacheWrite: 1.5,
    requestTiers: [
      { threshold: 32_000, input: 2.7, output: 13.5, cacheRead: 2.7, cacheWrite: 2.7 },
      { threshold: 128_000, input: 4.5, output: 22.5, cacheRead: 4.5, cacheWrite: 4.5 },
    ],
  },
  "qwen3-coder-30b-a3b-instruct": {
    provider: "qwen",
    input: 0.45,
    output: 2.25,
    cacheRead: 0.45,
    cacheWrite: 0.45,
    requestTiers: [
      { threshold: 32_000, input: 0.75, output: 3.75, cacheRead: 0.75, cacheWrite: 0.75 },
      { threshold: 128_000, input: 1.2, output: 6, cacheRead: 1.2, cacheWrite: 1.2 },
    ],
  },
  "qwen3-235b-a22b": { provider: "qwen", input: 0.7, output: 2.8, cacheRead: 0.7, cacheWrite: 0.7 },
  "qwen3-235b-a22b-instruct-2507": { provider: "qwen", input: 0.23, output: 0.92, cacheRead: 0.23, cacheWrite: 0.23 },
  "qwen3-235b-a22b-thinking-2507": { provider: "qwen", input: 0.23, output: 2.3, cacheRead: 0.23, cacheWrite: 0.23 },
  "qwq-32b": { provider: "qwen", input: 0.15, output: 0.4, cacheRead: 0.03, cacheWrite: 0 },
  "qwen3-max": {
    provider: "qwen",
    input: 1.2,
    output: 6,
    cacheRead: 0.12,
    cacheWrite: 1.5,
    requestTiers: [
      { threshold: 32_000, input: 2.4, output: 12, cacheRead: 0.24, cacheWrite: 3 },
      { threshold: 128_000, input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    ],
  },
  "qwen3.5-plus": {
    provider: "qwen",
    input: 0.4,
    output: 2.4,
    cacheRead: 0.04,
    cacheWrite: 0.5,
    requestTiers: [{ threshold: 256_000, input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.625 }],
  },
  "qwen3.5-flash": { provider: "qwen", input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.125 },
  "qwen3.6-plus": {
    provider: "qwen",
    input: 0.5,
    output: 3,
    cacheRead: 0.05,
    cacheWrite: 0.625,
    requestTiers: [{ threshold: 256_000, input: 2, output: 6, cacheRead: 0.2, cacheWrite: 2.5 }],
  },
  "qwen3.6-flash": {
    provider: "qwen",
    input: 0.25,
    output: 1.5,
    cacheRead: 0.025,
    cacheWrite: 0.3125,
    requestTiers: [{ threshold: 256_000, input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1.25 }],
  },
  "qwen3.7-max": { provider: "qwen", input: 2.5, output: 7.5, cacheRead: 0.25, cacheWrite: 3.125 },
  "qwen3.7-plus": {
    provider: "qwen",
    input: 0.4,
    output: 1.6,
    cacheRead: 0.04,
    cacheWrite: 0.5,
    requestTiers: [{ threshold: 256_000, input: 1.2, output: 4.8, cacheRead: 0.12, cacheWrite: 1.5 }],
  },
  "qwen3.7-flash": {
    provider: "qwen",
    input: 0.03,
    output: 0.13,
    cacheRead: 0.003,
    cacheWrite: 0.038,
    requestTiers: [
      { threshold: 32_000, input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.125 },
      { threshold: 256_000, input: 0.2, output: 0.8, cacheRead: 0.02, cacheWrite: 0.25 },
    ],
  },
  "qwen3.8-max": { provider: "qwen", input: 2, output: 6, cacheRead: 0.17, cacheWrite: 2.5 },
  "qwen3.8-flash": { provider: "qwen", input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0.2 },
  "qwen4-max": { provider: "qwen", input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 1.875, cacheWrite1h: 3 },
  "qwen4-35b-a3b": { provider: "qwen", input: 0.06, output: 0.36, cacheRead: 0.003, cacheWrite: 0.075, cacheWrite1h: 0.12 },

  // ByteDance Seed (Doubao in China, Dola elsewhere), from docs.byteplus.com/en/docs/ModelArk/1544106,
  // 1 January 2027; doubao-seed-1.6 from an archived copy. A longer prompt puts the whole request on the
  // next step. doubao-seed-code has a price in yuan only, so this one is not verified.
  "doubao-seed-code": { provider: "doubao", input: 0.18, output: 1.1, cacheRead: 0.036, cacheWrite: 0 },
  "doubao-seed-1.6": {
    provider: "doubao",
    input: 0.25,
    output: 2,
    cacheRead: 0.05,
    cacheWrite: 0.25,
    requestTiers: [{ threshold: 128_000, input: 0.5, output: 4, cacheRead: 0.05, cacheWrite: 0.5 }],
  },
  "seed-2-0-code-preview": {
    provider: "doubao",
    input: 0.5,
    output: 3,
    cacheRead: 0.1,
    cacheWrite: 0.5,
    requestTiers: [{ threshold: 128_000, input: 1, output: 6, cacheRead: 0.2, cacheWrite: 1 }],
  },
  "seed-2-0-pro": {
    provider: "doubao",
    input: 0.5,
    output: 3,
    cacheRead: 0.1,
    cacheWrite: 0.5,
    requestTiers: [{ threshold: 128_000, input: 1, output: 6, cacheRead: 0.2, cacheWrite: 1 }],
  },
  "seed-2-0-lite": {
    provider: "doubao",
    input: 0.25,
    output: 2,
    cacheRead: 0.05,
    cacheWrite: 0.25,
    requestTiers: [{ threshold: 128_000, input: 0.5, output: 4, cacheRead: 0.1, cacheWrite: 0.5 }],
  },
  "seed-2-0-mini": {
    provider: "doubao",
    input: 0.1,
    output: 0.4,
    cacheRead: 0.02,
    cacheWrite: 0.1,
    requestTiers: [{ threshold: 128_000, input: 0.2, output: 0.8, cacheRead: 0.04, cacheWrite: 0.2 }],
  },
  "dola-seed-2-1-turbo": { provider: "doubao", input: 0.5, output: 2.5, cacheRead: 0.1, cacheWrite: 0.5 },

  // xAI Grok, from docs.x.ai/developers/models, 1 January 2027; models before Grok 4.20 and grok-build-0.1
  // from archived copies. A prompt above the threshold puts the whole request on the higher price.
  "grok-3": { provider: "xai", input: 3, output: 15, cacheRead: 0.75, cacheWrite: 3 },
  "grok-3-mini": { provider: "xai", input: 0.3, output: 0.5, cacheRead: 0.075, cacheWrite: 0.3 },
  "grok-4": {
    provider: "xai",
    input: 3,
    output: 15,
    cacheRead: 0.75,
    cacheWrite: 3,
    requestTiers: [{ threshold: 128_000, input: 6, output: 30, cacheRead: 0.75, cacheWrite: 6 }],
  },
  "grok-4-fast": {
    provider: "xai",
    input: 0.2,
    output: 0.5,
    cacheRead: 0.05,
    cacheWrite: 0.2,
    requestTiers: [{ threshold: 128_000, input: 0.4, output: 1, cacheRead: 0.05, cacheWrite: 0.4 }],
  },
  "grok-4-1-fast": {
    provider: "xai",
    input: 0.2,
    output: 0.5,
    cacheRead: 0.05,
    cacheWrite: 0.2,
    requestTiers: [{ threshold: 128_000, input: 0.4, output: 1, cacheRead: 0.05, cacheWrite: 0.4 }],
  },
  "grok-4.20": {
    provider: "xai",
    input: 1.25,
    output: 2.5,
    cacheRead: 0.2,
    cacheWrite: 1.25,
    requestTiers: [{ threshold: 200_000, input: 2.5, output: 5, cacheRead: 0.4, cacheWrite: 2.5 }],
  },
  "grok-4.3": {
    provider: "xai",
    input: 1.25,
    output: 2.5,
    cacheRead: 0.2,
    cacheWrite: 1.25,
    requestTiers: [{ threshold: 200_000, input: 2.5, output: 5, cacheRead: 0.4, cacheWrite: 2.5 }],
  },
  "grok-4.5": {
    provider: "xai",
    input: 2,
    output: 6,
    cacheRead: 0.3,
    cacheWrite: 2,
    requestTiers: [{ threshold: 200_000, input: 4, output: 12, cacheRead: 0.6, cacheWrite: 4 }],
  },
  "grok-4.6": {
    provider: "xai",
    input: 2,
    output: 6,
    cacheRead: 0.5,
    cacheWrite: 2,
    requestTiers: [{ threshold: 200_000, input: 4, output: 12, cacheRead: 1, cacheWrite: 4 }],
  },
  "grok-4.7": {
    provider: "xai",
    input: 2,
    output: 6,
    cacheRead: 0.5,
    cacheWrite: 2,
    requestTiers: [{ threshold: 200_000, input: 4, output: 12, cacheRead: 1, cacheWrite: 4 }],
  },
  "grok-build-0.1": {
    provider: "xai",
    input: 1,
    output: 2,
    cacheRead: 0.2,
    cacheWrite: 1,
    requestTiers: [{ threshold: 200_000, input: 2, output: 4, cacheRead: 0.4, cacheWrite: 2 }],
  },
  "grok-code-fast-1": { provider: "xai", input: 0.2, output: 1.5, cacheRead: 0.02, cacheWrite: 0.2 },
});

/**
 * Archived / retired model pricing (consulted on direct lookup, NEVER during suffix stripping).
 */
export const ARCHIVED_MODEL_PRICING = Object.freeze({
  "claude-3-opus": {
    provider: "anthropic",
    input: 15,
    output: 75,
    cacheRead: 1.5,
    cacheWrite: 18.75,
    cacheWrite1h: 30,
  },
  "claude-3-sonnet": {
    provider: "anthropic",
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    cacheWrite1h: 6,
  },
  "claude-3-haiku": {
    provider: "anthropic",
    input: 0.25,
    output: 1.25,
    cacheRead: 0.03,
    cacheWrite: 0.3,
    cacheWrite1h: 0.5,
  },
  "zhipu/glm-5.2": { provider: "zai", input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4 },
  "zhipu/glm-5.3": { provider: "zai", input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4 },
});

export function isValidRate(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

// Aggregated counters span multiple requests. Request tiers cannot be inferred
// from their sum, so the short-context estimate is the common reference.
export function standardRates(pricing) {
  const baseInput = isValidRate(pricing.input) ? pricing.input : 0;
  const baseOutput = isValidRate(pricing.output) ? pricing.output : 0;
  const baseCacheRead = isValidRate(pricing.cacheRead) ? pricing.cacheRead : baseInput;
  const baseCacheWrite = isValidRate(pricing.cacheWrite) ? pricing.cacheWrite : baseInput;
  const baseCacheWrite1h = isValidRate(pricing.cacheWrite1h) ? pricing.cacheWrite1h : baseCacheWrite;
  return { baseInput, baseOutput, baseCacheRead, baseCacheWrite, baseCacheWrite1h };
}

export function standardCostUsd(buckets, rates) {
  const { baseInput, baseOutput, baseCacheRead, baseCacheWrite, baseCacheWrite1h } = rates;
  return (
    (buckets.input * baseInput +
      buckets.outputBillable * baseOutput +
      buckets.cacheRead * baseCacheRead +
      buckets.cacheWrite5m * baseCacheWrite +
      buckets.cacheWrite1h * baseCacheWrite1h) /
    1_000_000
  );
}

export function standardCacheSavings(buckets, pricing) {
  const cacheNotReported =
    buckets.cacheRead === 0 && buckets.cacheWrite === 0 && !buckets.cacheReported;
  const promptDenominator = buckets.cacheRead + buckets.cacheWrite + buckets.input;
  const cacheHitRate = cacheNotReported
    ? null
    : promptDenominator > 0
      ? buckets.cacheRead / promptDenominator
      : null;

  // Edge guard: require both valid inputPerM and cacheReadPerM; never treat null as $0.
  if (
    cacheNotReported ||
    !pricing ||
    !isValidRate(pricing.input) ||
    !isValidRate(pricing.cacheRead)
  ) {
    return {
      cacheHitRate,
      grossCacheSavingsUsd: null,
      netCacheSavingsUsd: null,
    };
  }

  const inputPerM = pricing.input;
  const cacheReadPerM = pricing.cacheRead;
  const cacheWritePerM = isValidRate(pricing.cacheWrite) ? pricing.cacheWrite : null;
  const cacheWrite1hPerM = isValidRate(pricing.cacheWrite1h) ? pricing.cacheWrite1h : cacheWritePerM;

  const grossCacheSavingsUsd =
    (buckets.cacheRead * Math.max(0, inputPerM - cacheReadPerM)) / 1_000_000;

  const write5mSurcharge =
    cacheWritePerM !== null ? Math.max(0, cacheWritePerM - inputPerM) : 0;
  const write1hSurcharge =
    cacheWrite1hPerM !== null ? Math.max(0, cacheWrite1hPerM - inputPerM) : 0;

  const netCacheSavingsUsd =
    (buckets.cacheRead * (inputPerM - cacheReadPerM) -
      buckets.cacheWrite5m * write5mSurcharge -
      buckets.cacheWrite1h * write1hSurcharge) /
    1_000_000;

  return {
    cacheHitRate,
    grossCacheSavingsUsd,
    netCacheSavingsUsd,
  };
}
