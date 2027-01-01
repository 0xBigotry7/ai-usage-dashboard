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
  "kimi-for-coding": "kimi-k2.7-code",
  "kimi-code": "kimi-k2.7-code",
  "k3.1-pro": "kimi-k3.1-pro",
  "kimi-code/k3.1-pro": "kimi-k3.1-pro",
  "k3.2-flash": "kimi-k3.2-flash",
  "kimi-code/k3.2-flash": "kimi-k3.2-flash",
  "big-pickle": "glm-4.7",
  "minimax-m3": "minimax/minimax-m3",
  "grok-4.7-build": "grok-4.7",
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

  // OpenAI GPT-4.1 / 4o / 5 / 5.2 / 5.4 / 5.5 / 6.x / o3 / o4-mini / codex
  "gpt-4o": { provider: "openai", input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 0 },
  "gpt-4o-mini": { provider: "openai", input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 },
  "gpt-4.1": { provider: "openai", input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
  "gpt-4.1-mini": { provider: "openai", input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0 },
  "gpt-4.1-nano": { provider: "openai", input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
  "gpt-5": {
    provider: "openai",
    input: 1.25,
    output: 10,
    cacheRead: 0.125,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 2.5, output: 20, cacheRead: 0.25, cacheWrite: 0 }],
  },
  "gpt-5-mini": { provider: "openai", input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 },
  "gpt-5-nano": { provider: "openai", input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0 },
  "gpt-5-pro": { provider: "openai", input: 15, output: 120, cacheRead: 1.5, cacheWrite: 0 },
  "gpt-5-codex": {
    provider: "openai",
    input: 1.25,
    output: 10,
    cacheRead: 0.125,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 2.5, output: 20, cacheRead: 0.25, cacheWrite: 0 }],
  },
  "gpt-5.1": {
    provider: "openai",
    input: 1.25,
    output: 10,
    cacheRead: 0.125,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 2.5, output: 20, cacheRead: 0.25, cacheWrite: 0 }],
  },
  "gpt-5.1-codex": { provider: "openai", input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5.1-codex-mini": { provider: "openai", input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 },
  "gpt-5.2": {
    provider: "openai",
    input: 1.75,
    output: 14,
    cacheRead: 0.175,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 3.5, output: 28, cacheRead: 0.35, cacheWrite: 0 }],
  },
  "gpt-5.2-codex": {
    provider: "openai",
    input: 1.75,
    output: 14,
    cacheRead: 0.175,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 3.5, output: 28, cacheRead: 0.35, cacheWrite: 0 }],
  },
  "gpt-5.2-pro": { provider: "openai", input: 21, output: 168, cacheRead: 2.1, cacheWrite: 0 },
  "gpt-5.3-codex": {
    provider: "openai",
    input: 1.75,
    output: 14,
    cacheRead: 0.175,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 3.5, output: 28, cacheRead: 0.35, cacheWrite: 0 }],
  },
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
  "gpt-5.4-pro": { provider: "openai", input: 30, output: 180, cacheRead: 3, cacheWrite: 0 },
  "gpt-5.5": {
    provider: "openai",
    input: 2.5,
    output: 15,
    cacheRead: 0.25,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 0 }],
  },
  "gpt-5.5-codex": {
    provider: "openai",
    input: 2.5,
    output: 15,
    cacheRead: 0.25,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 0 }],
  },
  "gpt-6": {
    provider: "openai",
    input: 3,
    output: 18,
    cacheRead: 0.3,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 6, output: 27, cacheRead: 0.6, cacheWrite: 0 }],
  },
  "gpt-6-mini": { provider: "openai", input: 0.6, output: 3.6, cacheRead: 0.06, cacheWrite: 0 },
  "gpt-6.1-sol": { provider: "openai", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
  "gpt-6.2-sol": { provider: "openai", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "gpt-6.1-astra": {
    provider: "openai",
    input: 2.5,
    output: 15,
    cacheRead: 0.25,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 0 }],
  },
  "gpt-6.3-astra": {
    provider: "openai",
    input: 2.5,
    output: 15,
    cacheRead: 0.25,
    cacheWrite: 0,
    requestTiers: [{ threshold: 272_000, input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 0 }],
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
  "o3-mini": { provider: "openai", input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0 },
  "o3-pro": { provider: "openai", input: 20, output: 80, cacheRead: 5, cacheWrite: 0 },
  "o4-mini": { provider: "openai", input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0 },
  "codex-mini-latest": { provider: "openai", input: 1.5, output: 6, cacheRead: 0.375, cacheWrite: 0 },

  // Google Gemini 2.5 / 3 / 4
  "gemini-2.5-pro": {
    provider: "google",
    input: 1.25,
    output: 10,
    cacheRead: 0.3125,
    cacheWrite: 0,
    requestTiers: [{ threshold: 200_000, input: 2.5, output: 15, cacheRead: 0.625, cacheWrite: 0 }],
  },
  "gemini-2.5-flash": { provider: "google", input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0 },
  "gemini-2.5-flash-lite": { provider: "google", input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
  "gemini-3-pro": {
    provider: "google",
    input: 2,
    output: 12,
    cacheRead: 0.2,
    cacheWrite: 0,
    requestTiers: [{ threshold: 200_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0 }],
  },
  "gemini-3-pro-preview": {
    provider: "google",
    input: 2,
    output: 12,
    cacheRead: 0.2,
    cacheWrite: 0,
    requestTiers: [{ threshold: 200_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0 }],
  },
  "gemini-3-flash": { provider: "google", input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0 },
  "gemini-3-flash-preview": { provider: "google", input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0 },
  "gemini-3-flash-lite": { provider: "google", input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
  "gemini-3.1-pro": {
    provider: "google",
    input: 2,
    output: 12,
    cacheRead: 0.2,
    cacheWrite: 0,
    requestTiers: [{ threshold: 200_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0 }],
  },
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
  "gemini-4-neon": {
    provider: "google",
    input: 2.5,
    output: 15,
    cacheRead: 0.25,
    cacheWrite: 0,
    requestTiers: [{ threshold: 200_000, input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 0 }],
  },
  "gemini-4-carbon": { provider: "google", input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
  "gemini-4-helium": { provider: "google", input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0 },
  "gemini-4-hydrogen": { provider: "google", input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },

  // Moonshot Kimi K2 / K2.5 / K2.7 / K3.x
  "kimi-k2": { provider: "moonshot", input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },
  "kimi-k2-0711-preview": { provider: "moonshot", input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },
  "kimi-k2-0905-preview": { provider: "moonshot", input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },
  "kimi-k2-thinking": { provider: "moonshot", input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },
  "kimi-k2.5": { provider: "moonshot", input: 0.6, output: 3, cacheRead: 0.1, cacheWrite: 0 },
  "kimi-k2.7-code": { provider: "moonshot", input: 0.6, output: 3, cacheRead: 0.1, cacheWrite: 0 },
  "kimi-k3": { provider: "moonshot", input: 0.8, output: 4, cacheRead: 0.12, cacheWrite: 0 },
  "kimi-k3.1-pro": { provider: "moonshot", input: 1, output: 5, cacheRead: 0.15, cacheWrite: 0 },
  "kimi-k3.2-flash": { provider: "moonshot", input: 0.35, output: 1.75, cacheRead: 0.05, cacheWrite: 0 },

  // DeepSeek V3 / R1
  "deepseek-chat": { provider: "deepseek", input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
  "deepseek-reasoner": { provider: "deepseek", input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
  "deepseek-v3": { provider: "deepseek", input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 },
  "deepseek-v3.1": { provider: "deepseek", input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
  "deepseek-v3.2": { provider: "deepseek", input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
  "deepseek-r1": { provider: "deepseek", input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0 },

  // Zhipu GLM-4.5 / 4.7 / 5
  "glm-4.5": { provider: "zai", input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  "glm-4.5-air": { provider: "zai", input: 0.2, output: 1.1, cacheRead: 0.03, cacheWrite: 0 },
  "glm-4.7": { provider: "zai", input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  "glm-5": { provider: "zai", input: 0.8, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },

  // MiniMax M2 / M2.5 / M3
  "minimax-m2": { provider: "minimax", input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375 },
  "minimax-m2.1": { provider: "minimax", input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375 },
  "minimax-m2.5": { provider: "minimax", input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375 },
  "minimax-m2.7": { provider: "minimax", input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.375 },
  "minimax-m2.7-highspeed": { provider: "minimax", input: 0.6, output: 2.4, cacheRead: 0.06, cacheWrite: 0.375 },
  // No price is listed for writing to the cache, so those tokens cost what input does.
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

  // Alibaba Qwen3-Coder / QwQ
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
    cacheRead: 0.2,
    cacheWrite: 0,
    progressiveTiers: [{ threshold: 128_000, input: 1.8, output: 9, cacheRead: 0.36, cacheWrite: 0 }],
  },
  "qwen3-235b-a22b": { provider: "qwen", input: 0.22, output: 0.88, cacheRead: 0.05, cacheWrite: 0 },
  "qwq-32b": { provider: "qwen", input: 0.15, output: 0.4, cacheRead: 0.03, cacheWrite: 0 },

  // ByteDance Doubao Seed-Code
  "doubao-seed-code": { provider: "doubao", input: 0.18, output: 1.1, cacheRead: 0.036, cacheWrite: 0 },
  "doubao-seed-1.6": { provider: "doubao", input: 0.15, output: 1.2, cacheRead: 0.03, cacheWrite: 0 },

  // xAI Grok
  "grok-3": { provider: "xai", input: 3, output: 15, cacheRead: 0.75, cacheWrite: 0 },
  "grok-3-mini": { provider: "xai", input: 0.3, output: 0.5, cacheRead: 0.075, cacheWrite: 0 },
  "grok-4": {
    provider: "xai",
    input: 3,
    output: 15,
    cacheRead: 0.75,
    cacheWrite: 0,
    requestTiers: [{ threshold: 200_000, input: 6, output: 30, cacheRead: 1.5, cacheWrite: 0 }],
  },
  // The same goes for these: xAI lists input, cached input and output only.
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
  "grok-code-fast-1": { provider: "xai", input: 0.2, output: 1.5, cacheRead: 0.02, cacheWrite: 0 },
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
  "zhipu/glm-5.2": { provider: "zai", input: 0.8, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },
  "zhipu/glm-5.3": { provider: "zai", input: 0.8, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },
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
