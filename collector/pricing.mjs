import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const CATALOG_FRESH_MS = 60 * 60 * 1000;
export const CATALOG_RETRY_BASE_MS = 5 * 60 * 1000;
export const CATALOG_RETRY_MAX_MS = 30 * 60 * 1000;
const CATALOG_FETCH_TIMEOUT_MS = 10_000;
const MAX_CATALOG_BYTES = 20 * 1024 * 1024;
const MAX_SUFFIX_STRIP_SEGMENTS = 4;
const MAX_PREFIX_STRIP_SEGMENTS = 2;
const MIN_FUZZY_MATCH_LEN = 5;

export const CATALOG_SOURCES = Object.freeze({
  litellm: {
    file: "pricing-litellm.json",
    url: "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
  },
  openrouter: {
    file: "pricing-openrouter.json",
    url: "https://openrouter.ai/api/v1/models",
  },
  modelsDev: {
    file: "pricing-models-dev.json",
    url: "https://models.dev/api.json",
  },
});

export const ROUTING_LABEL_BLOCKLIST = new Set([
  "auto",
  "mini",
  "chat",
  "base",
  "claude",
  "anthropic",
  "gemini",
  "model",
  "router",
  "default",
  "unknown",
  "<synthetic>",
]);

const FUZZY_BLOCKLIST = new Set([
  ...ROUTING_LABEL_BLOCKLIST,
  "openai",
  "google",
  "deepseek",
  "qwen",
  "kimi",
  "minimax",
  "zhipu",
  "doubao",
  "grok",
  "codex",
  "custom",
  "local",
  "proxy",
  "latest",
  "preview",
]);

const RESELLER_PREFIXES = [
  "bedrock/",
  "vertex_ai/",
  "vertex/",
  "openrouter/",
  "azure/",
  "azure_ai/",
  "together_ai/",
  "fireworks_ai/",
  "groq/",
  "cloudflare/",
  "replicate/",
  "perplexity/",
];

const RECOGNIZED_PAREN_TIERS = new Set(["low", "medium", "high", "xhigh", "fast"]);

const CLAUDE_MINOR_PROTECTED_RE = /^claude-(?:opus|sonnet|haiku)-\d+-\d+$/;
const DATED_ISO_SUFFIX_RE = /-\d{4}-\d{2}-\d{2}$/;
const DATED_COMPACT_SUFFIX_RE = /-\d{8}$/;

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
  "model_placeholder_m1": "gemini-2.5-flash",
  "model_placeholder_m2": "gemini-2.5-pro",
  "model_placeholder_m7": "claude-sonnet-4-6",
  "model_placeholder_m8": "claude-opus-4-6",
  "model_placeholder_m18": "gemini-3-pro",
  "model_placeholder_m19": "gemini-3-flash",
});

/**
 * Built-in verified baseline pricing table (USD per 1M tokens).
 * Always available offline with zero network calls.
 */
export const BASELINE_MODEL_PRICING = Object.freeze({
  // Anthropic Claude 4 / 4.5 / 4.6
  "claude-opus-4-6": {
    provider: "anthropic",
    input: 5,
    output: 25,
    cacheRead: 0.5,
    cacheWrite: 6.25,
    cacheWrite1h: 10,
    progressiveTiers: [
      { threshold: 200_000, input: 10, output: 37.5, cacheRead: 1, cacheWrite: 12.5, cacheWrite1h: 20 },
    ],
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
  "claude-sonnet-4-6": {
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
  "minimax/minimax-m3": { provider: "minimax", input: 0.4, output: 1.6, cacheRead: 0.04, cacheWrite: 0.5 },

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
  "claude-haiku-5-5": {
    provider: "anthropic",
    input: 1.2,
    output: 6,
    cacheRead: 0.12,
    cacheWrite: 1.5,
    cacheWrite1h: 2.4,
    requestTiers: [{ threshold: 100_000, input: 2.4, output: 12, cacheRead: 0.24, cacheWrite: 3, cacheWrite1h: 4.8 }],
  },
  "zhipu/glm-5.2": { provider: "zai", input: 0.8, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },
  "zhipu/glm-5.3": { provider: "zai", input: 0.8, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },
});

function isValidRate(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function finiteNonNeg(value) {
  const num = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function clampNonNeg(value) {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function hasLongContextTiers(entry) {
  return Boolean(
    (Array.isArray(entry?.progressiveTiers) && entry.progressiveTiers.length > 0) ||
      (Array.isArray(entry?.requestTiers) && entry.requestTiers.length > 0),
  );
}

function isResellerKey(key) {
  const lower = String(key || "").toLowerCase();
  return RESELLER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function defaultConfigDir(configDir = null, env = process.env) {
  if (typeof configDir === "string" && configDir.trim()) return configDir.trim();
  return join(env?.HOME || homedir(), ".usage-hub");
}

function isOfflineEnv(env = process.env) {
  return /^(?:1|true|yes|on)$/i.test(String(env?.USAGE_HUB_OFFLINE ?? "").trim());
}

/**
 * Parses a single custom pricing record using tokscale-compatible or concise keys.
 * Requires at least one of inputPerM or outputPerM (0 = explicit free; undefined = unset).
 */
export function normalizeCustomPricingEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const input = finiteNonNeg(raw.input_cost_per_million_tokens ?? raw.inputPerM ?? raw.input);
  const output = finiteNonNeg(raw.output_cost_per_million_tokens ?? raw.outputPerM ?? raw.output);
  if (input === null && output === null) return null;
  const cacheRead = finiteNonNeg(
    raw.cache_read_input_token_cost_per_million_tokens ?? raw.cacheReadPerM ?? raw.cacheRead,
  );
  const cacheWrite = finiteNonNeg(
    raw.cache_creation_input_token_cost_per_million_tokens ?? raw.cacheWritePerM ?? raw.cacheWrite,
  );
  const cacheWrite1h = finiteNonNeg(
    raw.cache_creation_input_token_cost_per_million_tokens_above_1hr ??
      raw.cacheWrite1hPerM ??
      raw.cacheWrite1h,
  );
  return {
    provider: typeof raw.provider === "string" ? raw.provider.trim().toLowerCase() : "custom",
    input: input ?? 0,
    output: output ?? 0,
    cacheRead,
    cacheWrite,
    cacheWrite1h,
    ...(Array.isArray(raw.progressiveTiers) ? { progressiveTiers: raw.progressiveTiers } : {}),
    ...(Array.isArray(raw.requestTiers) ? { requestTiers: raw.requestTiers } : {}),
  };
}

/**
 * Loads custom user pricing overrides from `~/.usage-hub/custom-pricing.json`.
 */
export async function loadCustomPricing(options = {}) {
  const path =
    typeof options === "string"
      ? options
      : options.customPricingPath || join(defaultConfigDir(options.configDir, options.env), "custom-pricing.json");
  try {
    const raw = JSON.parse(await readFile(path, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const entries = raw.models && typeof raw.models === "object" && !Array.isArray(raw.models) ? raw.models : raw;
    const normalized = {};
    for (const [modelId, value] of Object.entries(entries)) {
      if (typeof modelId !== "string" || !modelId.trim()) continue;
      const entry = normalizeCustomPricingEntry(value);
      if (entry) {
        normalized[modelId.trim().toLowerCase()] = entry;
      }
    }
    return normalized;
  } catch {
    return {};
  }
}

/**
 * Merges managed custom pricing entries with existing hand-edited entries via a sidecar list
 * of managed IDs so manual edits always survive.
 */
export function mergeManagedCustomPricing(existing = {}, managedUpdates = {}, previousManagedIds = []) {
  const prevManaged = new Set(previousManagedIds.map((id) => String(id).trim().toLowerCase()));
  const result = {};
  for (const [id, entry] of Object.entries(existing || {})) {
    const key = id.trim().toLowerCase();
    if (!prevManaged.has(key)) {
      result[key] = entry;
    }
  }
  const nextManagedIds = [];
  for (const [id, rawEntry] of Object.entries(managedUpdates || {})) {
    const key = id.trim().toLowerCase();
    const normalized = normalizeCustomPricingEntry(rawEntry);
    if (!normalized) continue;
    // Hand-edited non-managed entries always win over managed defaults.
    if (!Object.hasOwn(result, key)) {
      result[key] = normalized;
      nextManagedIds.push(key);
    }
  }
  nextManagedIds.sort();
  return { merged: result, managedIds: nextManagedIds };
}

/**
 * Parses LiteLLM model_prices_and_context_window.json format into USD/1M entries.
 * Explicitly filters out `github_copilot/*` ($0 subscription rows) and entries lacking usable rates.
 */
export function parseLitellmCatalog(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result = {};
  const tierThresholds = [
    { suffix: "above_128k_tokens", threshold: 128_000 },
    { suffix: "above_200k_tokens", threshold: 200_000 },
    { suffix: "above_256k_tokens", threshold: 256_000 },
    { suffix: "above_272k_tokens", threshold: 272_000 },
  ];

  for (const [rawKey, entry] of Object.entries(raw)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const key = rawKey.trim().toLowerCase();
    if (!key || key === "sample_spec") continue;
    if (key.startsWith("github_copilot/")) continue;

    const inputPerToken = finiteNonNeg(entry.input_cost_per_token);
    const outputPerToken = finiteNonNeg(entry.output_cost_per_token);
    if (inputPerToken === null && outputPerToken === null) continue;
    if ((inputPerToken ?? 0) === 0 && (outputPerToken ?? 0) === 0) continue;

    const cacheReadPerToken = finiteNonNeg(entry.cache_read_input_token_cost);
    const cacheWritePerToken = finiteNonNeg(entry.cache_creation_input_token_cost);
    const cacheWrite1hPerToken = finiteNonNeg(entry.cache_creation_input_token_cost_above_1hr);

    const progressiveTiers = [];
    for (const { suffix, threshold } of tierThresholds) {
      const ti = finiteNonNeg(entry[`input_cost_per_token_${suffix}`]);
      const to = finiteNonNeg(entry[`output_cost_per_token_${suffix}`]);
      const tcr = finiteNonNeg(entry[`cache_read_input_token_cost_${suffix}`]);
      const tcw = finiteNonNeg(entry[`cache_creation_input_token_cost_${suffix}`]);
      const tcw1h = finiteNonNeg(entry[`cache_creation_input_token_cost_above_1hr_${suffix}`]);
      if (ti !== null || to !== null || tcr !== null || tcw !== null || tcw1h !== null) {
        progressiveTiers.push({
          threshold,
          ...(ti !== null ? { input: ti * 1_000_000 } : {}),
          ...(to !== null ? { output: to * 1_000_000 } : {}),
          ...(tcr !== null ? { cacheRead: tcr * 1_000_000 } : {}),
          ...(tcw !== null ? { cacheWrite: tcw * 1_000_000 } : {}),
          ...(tcw1h !== null ? { cacheWrite1h: tcw1h * 1_000_000 } : {}),
        });
      }
    }

    result[key] = {
      provider: typeof entry.litellm_provider === "string" ? entry.litellm_provider.toLowerCase() : null,
      input: (inputPerToken ?? 0) * 1_000_000,
      output: (outputPerToken ?? 0) * 1_000_000,
      cacheRead: cacheReadPerToken !== null ? cacheReadPerToken * 1_000_000 : null,
      cacheWrite: cacheWritePerToken !== null ? cacheWritePerToken * 1_000_000 : null,
      cacheWrite1h: cacheWrite1hPerToken !== null ? cacheWrite1hPerToken * 1_000_000 : null,
      ...(progressiveTiers.length > 0 ? { progressiveTiers } : {}),
    };
  }
  return result;
}

/**
 * Parses OpenRouter `/api/v1/models` payload into USD/1M entries.
 */
export function parseOpenRouterCatalog(raw) {
  const list = Array.isArray(raw?.data) ? raw.data : Array.isArray(raw) ? raw : [];
  const result = {};
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const id = typeof item.id === "string" ? item.id.trim().toLowerCase() : "";
    if (!id || id.startsWith("github_copilot/")) continue;
    const p = item.pricing;
    if (!p || typeof p !== "object") continue;
    const prompt = finiteNonNeg(p.prompt);
    const completion = finiteNonNeg(p.completion);
    if (prompt === null && completion === null) continue;
    const cacheRead = finiteNonNeg(p.input_cache_read);
    const cacheWrite = finiteNonNeg(p.input_cache_write);
    const slashIdx = id.indexOf("/");
    result[id] = {
      provider: slashIdx > 0 ? id.slice(0, slashIdx) : null,
      input: (prompt ?? 0) * 1_000_000,
      output: (completion ?? 0) * 1_000_000,
      cacheRead: cacheRead !== null ? cacheRead * 1_000_000 : null,
      cacheWrite: cacheWrite !== null ? cacheWrite * 1_000_000 : null,
      cacheWrite1h: null,
    };
  }
  return result;
}

/**
 * Parses models.dev `/api.json` payload into USD/1M entries.
 */
export function parseModelsDevCatalog(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result = {};
  for (const [providerKey, providerEntry] of Object.entries(raw)) {
    if (!providerEntry || typeof providerEntry !== "object") continue;
    const providerId = providerKey.trim().toLowerCase();
    if (providerId === "github-copilot" || providerId === "github_copilot") continue;
    const models = providerEntry.models;
    if (!models || typeof models !== "object" || Array.isArray(models)) continue;
    for (const [modelKey, modelEntry] of Object.entries(models)) {
      if (!modelEntry || typeof modelEntry !== "object") continue;
      const cost = modelEntry.cost;
      if (!cost || typeof cost !== "object") continue;
      const input = finiteNonNeg(cost.input);
      const output = finiteNonNeg(cost.output);
      if (input === null && output === null) continue;
      const cacheRead = finiteNonNeg(cost.cache_read);
      const cacheWrite = finiteNonNeg(cost.cache_write);
      const id = modelKey.trim().toLowerCase();
      if (!id) continue;
      const normalized = {
        provider: providerId,
        input: input ?? 0,
        output: output ?? 0,
        cacheRead,
        cacheWrite,
        cacheWrite1h: null,
      };
      result[`${providerId}/${id}`] = normalized;
      if (!Object.hasOwn(result, id)) {
        result[id] = normalized;
      }
    }
  }
  return result;
}

const catalogState = new Map();

function computeBackoffMs(failures, randomFn = Math.random) {
  const step = Math.min(CATALOG_RETRY_MAX_MS, CATALOG_RETRY_BASE_MS * 2 ** Math.max(0, failures - 1));
  const jitter = 1 + clamp(Number(randomFn()) || 0, 0, 1) * 0.2;
  return Math.round(step * jitter);
}

async function readBoundedJsonResponse(response, maxBytes = MAX_CATALOG_BYTES) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error("Pricing catalog response too large");
  }
  if (!response.body || typeof response.body[Symbol.asyncIterator] !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("Pricing catalog response too large");
    }
    return JSON.parse(text);
  }
  const decoder = new TextDecoder("utf-8");
  let bytes = 0;
  let text = "";
  for await (const chunk of response.body) {
    const view = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    bytes += view.byteLength;
    if (bytes > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error("Pricing catalog response too large");
    }
    text += typeof chunk === "string" ? chunk : decoder.decode(view, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

async function writeAtomicJson(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600, flag: "wx", flush: true });
    await rename(tmp, filePath);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

async function readCachedCatalog(filePath, parser, nowMs) {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    return { entries: {}, fresh: false, fingerprint: null };
  }
  const fingerprint = `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  const fresh = nowMs - info.mtimeMs >= 0 && nowMs - info.mtimeMs < CATALOG_FRESH_MS;
  const cachedMem = catalogState.get(filePath);
  if (cachedMem && cachedMem.fingerprint === fingerprint) {
    return { entries: cachedMem.entries, fresh, fingerprint };
  }
  try {
    const raw = JSON.parse(await readFile(filePath, "utf8"));
    const entries = parser(raw);
    catalogState.set(filePath, {
      ...(cachedMem || {}),
      fingerprint,
      entries,
    });
    return { entries, fresh, fingerprint };
  } catch {
    return { entries: {}, fresh: false, fingerprint: null };
  }
}

/**
 * Loads cached pricing catalogs from `<configDir>/cache/pricing-*.json` and optionally
 * refreshes stale catalogs when `allowNetwork: true` (non-blocking backoff on failure;
 * never throws when offline).
 */
export async function loadPricingCatalogs(options = {}) {
  const {
    configDir = null,
    env = process.env,
    now = Date.now(),
    allowNetwork = false,
    offline = false,
    forceRefresh = false,
    fetchImpl = fetch,
    randomFn = Math.random,
    timeoutMs = CATALOG_FETCH_TIMEOUT_MS,
  } = options;

  const nowMs = Number.isFinite(now) ? now : Date.now();
  const cacheDir = join(defaultConfigDir(configDir, env), "cache");
  const networkAllowed = allowNetwork === true && !offline && !isOfflineEnv(env);

  const specs = [
    { name: "litellm", ...CATALOG_SOURCES.litellm, parse: parseLitellmCatalog },
    { name: "openrouter", ...CATALOG_SOURCES.openrouter, parse: parseOpenRouterCatalog },
    { name: "modelsDev", ...CATALOG_SOURCES.modelsDev, parse: parseModelsDevCatalog },
  ];

  const catalogs = { litellm: {}, openrouter: {}, modelsDev: {} };

  await Promise.all(
    specs.map(async (spec) => {
      const filePath = join(cacheDir, spec.file);
      const cached = await readCachedCatalog(filePath, spec.parse, nowMs);
      catalogs[spec.name] = cached.entries;

      if (!networkAllowed || (cached.fresh && !forceRefresh)) {
        return;
      }

      const mem = catalogState.get(filePath) || { failures: 0, nextRetryAt: 0 };
      if (!forceRefresh && mem.nextRetryAt && nowMs < mem.nextRetryAt) {
        return;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
      try {
        const res = await fetchImpl(spec.url, {
          method: "GET",
          credentials: "omit",
          redirect: "error",
          referrerPolicy: "no-referrer",
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res?.ok) {
          await res?.body?.cancel?.().catch(() => {});
          throw new Error(`HTTP ${res?.status ?? 0}`);
        }
        const raw = await readBoundedJsonResponse(res);
        const parsed = spec.parse(raw);
        if (Object.keys(parsed).length > 0) {
          catalogs[spec.name] = parsed;
          try {
            await writeAtomicJson(filePath, raw);
            const info = await stat(filePath);
            catalogState.set(filePath, {
              fingerprint: `${info.size}:${info.mtimeMs}:${info.ctimeMs}`,
              entries: parsed,
              failures: 0,
              nextRetryAt: 0,
            });
          } catch {
            // Disk write failure is non-fatal.
          }
        }
      } catch {
        const failures = (mem.failures || 0) + 1;
        catalogState.set(filePath, {
          ...mem,
          failures,
          nextRetryAt: nowMs + computeBackoffMs(failures, randomFn),
        });
      } finally {
        clearTimeout(timer);
      }
    }),
  );

  return catalogs;
}

export function _resetPricingCatalogState() {
  catalogState.clear();
}

function inferProviderHint(rawModelId) {
  if (typeof rawModelId !== "string") return null;
  const trimmed = rawModelId.trim().toLowerCase();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const org = trimmed.slice(0, slashIdx);
    if (org === "anthropic" || org === "claude") return "anthropic";
    if (org === "openai") return "openai";
    if (org === "google" || org === "gemini") return "google";
    if (org === "moonshot" || org === "moonshotai" || org === "kimi") return "moonshot";
    if (org === "deepseek") return "deepseek";
    if (org === "zhipu" || org === "zhipuai" || org === "zai" || org === "z-ai") return "zai";
    if (org === "minimax") return "minimax";
    if (org === "qwen" || org === "alibaba") return "qwen";
    if (org === "doubao" || org === "volcengine" || org === "bytedance") return "doubao";
    if (org === "xai" || org === "x-ai") return "xai";
    return org;
  }
  if (trimmed.startsWith("claude")) return "anthropic";
  if (/^(?:gpt|o[134]|codex)/.test(trimmed)) return "openai";
  if (trimmed.startsWith("gemini")) return "google";
  if (trimmed.startsWith("kimi")) return "moonshot";
  if (trimmed.startsWith("deepseek")) return "deepseek";
  if (trimmed.startsWith("glm")) return "zai";
  if (trimmed.startsWith("minimax")) return "minimax";
  if (trimmed.startsWith("qwen") || trimmed.startsWith("qwq")) return "qwen";
  if (trimmed.startsWith("doubao")) return "doubao";
  if (trimmed.startsWith("grok")) return "xai";
  return null;
}

function hasUnrecognizedParenSuffix(str) {
  const matches = [...str.matchAll(/\(([^)]*)\)/g)];
  if (matches.length === 0) return false;
  for (const match of matches) {
    const inner = match[1].trim().toLowerCase();
    if (!RECOGNIZED_PAREN_TIERS.has(inner)) {
      return true;
    }
  }
  return false;
}

function normalizeModelString(raw) {
  let s = raw.trim().toLowerCase();
  // Strip recognized CLIProxyAPI parenthesized reasoning/fast tiers.
  s = s.replace(/\s*\((low|medium|high|xhigh|fast)\)\s*/g, " ").trim();
  // Normalize OpenAI fast-mode flags.
  s = s.replace(/(?::fast|-fast-mode|\[fast\])$/g, "").trim();
  return s;
}

function normalizeClaudeVersionVariants(id) {
  const variants = [];
  // Convert dotted minor on Claude 4.x/3.x (e.g. claude-opus-4.6 -> claude-opus-4-6)
  const dotFixed = id.replace(/^(claude-(?:opus|sonnet|haiku)-)(\d+)\.(\d+)(.*)$/, "$1$2-$3$4");
  if (dotFixed !== id) variants.push(dotFixed);

  // Reorder claude-4-6-sonnet / claude-4.6-sonnet <-> claude-sonnet-4-6
  const reorderedA = id.replace(
    /^claude-(\d+)[.-](\d+)-(opus|sonnet|haiku)(.*)$/,
    "claude-$3-$1-$2$4",
  );
  if (reorderedA !== id) variants.push(reorderedA);

  const reorderedB = id.replace(
    /^claude-(opus|sonnet|haiku)-(\d+)[.-](\d+)(.*)$/,
    "claude-$2-$3-$1$4",
  );
  if (reorderedB !== id) variants.push(reorderedB);

  // Reorder major-only claude-4-sonnet <-> claude-sonnet-4
  const reorderedC = id.replace(/^claude-(\d+)-(opus|sonnet|haiku)(.*)$/, "claude-$2-$1$3");
  if (reorderedC !== id) variants.push(reorderedC);

  return [...new Set(variants)];
}

function extractTailModel(id) {
  const idx = id.lastIndexOf("/");
  return idx >= 0 ? id.slice(idx + 1) : id;
}

function lookupInSourceMap(map, candidates) {
  if (!map) return null;
  for (const key of candidates) {
    if (Object.hasOwn(map, key)) {
      return { key, pricing: map[key] };
    }
  }
  return null;
}

function lookupDirect(id, { providerHint, catalogs, baseline, archived, allowArchive }) {
  const tail = extractTailModel(id);
  const candidates = [id];
  if (providerHint && !id.includes("/")) {
    candidates.push(`${providerHint}/${id}`);
  }
  if (tail !== id) {
    candidates.push(tail);
  }
  const uniqueCandidates = [...new Set(candidates)];

  const litellmHit = lookupInSourceMap(catalogs?.litellm, uniqueCandidates);
  const openrouterHit = lookupInSourceMap(catalogs?.openrouter, uniqueCandidates);
  const modelsDevHit = lookupInSourceMap(catalogs?.modelsDev, uniqueCandidates);
  const baselineHit = lookupInSourceMap(baseline, uniqueCandidates);

  // Prefer LiteLLM when OpenRouter lacks long-context tiers.
  if (litellmHit && openrouterHit) {
    if (hasLongContextTiers(litellmHit.pricing) && !hasLongContextTiers(openrouterHit.pricing)) {
      return { source: "litellm", canonicalId: litellmHit.key, pricing: litellmHit.pricing };
    }
    return { source: "litellm", canonicalId: litellmHit.key, pricing: litellmHit.pricing };
  }
  if (litellmHit) {
    return { source: "litellm", canonicalId: litellmHit.key, pricing: litellmHit.pricing };
  }
  if (openrouterHit) {
    // If baseline has long-context tiers and OpenRouter doesn't, merge/prefer baseline tiers.
    if (baselineHit && hasLongContextTiers(baselineHit.pricing) && !hasLongContextTiers(openrouterHit.pricing)) {
      return {
        source: "openrouter+baseline_tiers",
        canonicalId: openrouterHit.key,
        pricing: {
          ...openrouterHit.pricing,
          ...(baselineHit.pricing.progressiveTiers ? { progressiveTiers: baselineHit.pricing.progressiveTiers } : {}),
          ...(baselineHit.pricing.requestTiers ? { requestTiers: baselineHit.pricing.requestTiers } : {}),
        },
      };
    }
    return { source: "openrouter", canonicalId: openrouterHit.key, pricing: openrouterHit.pricing };
  }
  if (modelsDevHit) {
    return { source: "models_dev", canonicalId: modelsDevHit.key, pricing: modelsDevHit.pricing };
  }
  if (baselineHit) {
    return { source: "baseline", canonicalId: baselineHit.key, pricing: baselineHit.pricing };
  }
  if (allowArchive) {
    const archivedHit = lookupInSourceMap(archived, uniqueCandidates);
    if (archivedHit) {
      return { source: "archived", canonicalId: archivedHit.key, pricing: archivedHit.pricing };
    }
  }
  return null;
}

function isProtectedMinorStrip(candidate, strippedCandidate) {
  // Never strip a numeric minor version from a Claude model (e.g. claude-sonnet-4-5 -> claude-sonnet-4).
  if (CLAUDE_MINOR_PROTECTED_RE.test(candidate) && /^claude-(?:opus|sonnet|haiku)-\d+$/.test(strippedCandidate)) {
    return true;
  }
  return false;
}

function trySuffixStrip(id, lookupCtx) {
  let current = id;
  for (let step = 0; step < MAX_SUFFIX_STRIP_SEGMENTS; step += 1) {
    const dashIdx = current.lastIndexOf("-");
    if (dashIdx <= 0) break;
    const removedSegment = current.slice(dashIdx + 1);
    const next = current.slice(0, dashIdx);
    // Do NOT strip `-free` (real catalog ID suffix) or single-char non-version segments or protected Claude minor.
    if (removedSegment === "free") break;
    if (removedSegment.length < 2) break;
    if (next.length < 2) break;
    if (isProtectedMinorStrip(current, next)) break;
    if (ROUTING_LABEL_BLOCKLIST.has(extractTailModel(next))) break;

    const hit = lookupDirect(next, { ...lookupCtx, allowArchive: false });
    if (hit) {
      return { ...hit, via: "suffix_strip" };
    }
    current = next;
  }
  return null;
}

function extractNumericVersionSignature(id) {
  const tail = extractTailModel(id);
  const match = tail.match(/(\d+(?:[.-]\d+)*)/);
  return match ? match[1].replace(/\./g, "-") : null;
}

function tryFuzzyMatch(id, { catalogs, baseline }) {
  const tail = extractTailModel(id);
  if (tail.length < MIN_FUZZY_MATCH_LEN) return null;
  if (FUZZY_BLOCKLIST.has(tail)) return null;

  const queryVersion = extractNumericVersionSignature(tail);
  const sources = [
    { name: "litellm", map: catalogs?.litellm },
    { name: "openrouter", map: catalogs?.openrouter },
    { name: "models_dev", map: catalogs?.modelsDev },
    { name: "baseline", map: baseline },
  ];

  const matches = [];
  for (const { name, map } of sources) {
    if (!map) continue;
    for (const [key, pricing] of Object.entries(map)) {
      const keyTail = extractTailModel(key);
      if (keyTail.length < MIN_FUZZY_MATCH_LEN) continue;
      const isContained = keyTail.includes(tail) || tail.includes(keyTail);
      if (!isContained) continue;

      // Never fuzzy-match a `-free` model to a paid model (or vice versa).
      if (tail.endsWith("-free") !== keyTail.endsWith("-free")) continue;

      // Guard against fuzzy matching across different minor versions (e.g. 4-9 vs 4-5).
      const keyVersion = extractNumericVersionSignature(keyTail);
      if (queryVersion && keyVersion && queryVersion !== keyVersion) continue;

      const resellerPenalty = isResellerKey(key) ? 1 : 0;
      const lengthDiff = Math.abs(keyTail.length - tail.length);
      matches.push({
        source: name,
        canonicalId: key,
        pricing,
        resellerPenalty,
        lengthDiff,
      });
    }
  }

  if (matches.length === 0) return null;
  matches.sort((a, b) => a.resellerPenalty - b.resellerPenalty || a.lengthDiff - b.lengthDiff);
  const best = matches[0];
  return {
    source: best.source,
    canonicalId: best.canonicalId,
    pricing: best.pricing,
    via: "fuzzy",
  };
}

/**
 * Resolves pricing for a model ID following the exact Wave 2 resolution ladder:
 * custom pricing -> routing-label blocklist -> explicit alias table ->
 * normalization -> direct lookup -> fallback erosion (router prefix, date strip,
 * Claude version reorder without stripping minor, suffix strip, prefix strip, guarded fuzzy).
 */
export function resolveModelPricing(modelId, options = {}) {
  const raw = typeof modelId === "string" ? modelId.trim() : "";
  if (!raw) {
    return { resolved: false, modelId: raw, canonicalId: null, source: null, provider: null, reason: "empty_model_id", pricing: null };
  }

  const rawLower = raw.toLowerCase();
  const providerHint = options.provider ? String(options.provider).trim().toLowerCase() : inferProviderHint(rawLower);
  const customPricing = options.customPricing || null;
  const catalogs = options.catalogs || null;
  const baseline = options.baselinePricing || BASELINE_MODEL_PRICING;
  const archived = options.archivedPricing || ARCHIVED_MODEL_PRICING;

  // Step 2 (Step 1 provider-reported cost is checked in computeTokenCost):
  // Custom pricing always overrides catalogs and blocklist.
  if (customPricing) {
    const customDirect = customPricing[rawLower] || customPricing[extractTailModel(rawLower)];
    if (customDirect) {
      const normalized = normalizeCustomPricingEntry(customDirect) || customDirect;
      return {
        resolved: true,
        modelId: raw,
        canonicalId: rawLower,
        source: "custom",
        provider: normalized.provider || providerHint || "custom",
        pricing: normalized,
      };
    }
  }

  // Step 3: Routing-label blocklist & unrecognized parenthesized suffixes.
  if (ROUTING_LABEL_BLOCKLIST.has(rawLower) || hasUnrecognizedParenSuffix(rawLower)) {
    return {
      resolved: false,
      modelId: raw,
      canonicalId: null,
      source: null,
      provider: providerHint,
      reason: "routing_label_blocklist",
      pricing: null,
    };
  }

  // Step 4 & 5: Normalization + Explicit Alias Table.
  const normalized = normalizeModelString(rawLower);
  if (ROUTING_LABEL_BLOCKLIST.has(normalized)) {
    return {
      resolved: false,
      modelId: raw,
      canonicalId: null,
      source: null,
      provider: providerHint,
      reason: "routing_label_blocklist",
      pricing: null,
    };
  }

  const normalizedTail = extractTailModel(normalized);
  const aliased =
    MODEL_ALIASES[normalized] ||
    MODEL_ALIASES[normalizedTail] ||
    normalized;

  const lookupCtx = {
    providerHint: inferProviderHint(aliased) || providerHint,
    catalogs,
    baseline,
    archived,
    allowArchive: true,
  };

  // Check custom pricing again after normalization/aliasing (e.g. user defined canonical ID).
  if (customPricing && (customPricing[aliased] || customPricing[extractTailModel(aliased)])) {
    const customHit = customPricing[aliased] || customPricing[extractTailModel(aliased)];
    const normCustom = normalizeCustomPricingEntry(customHit) || customHit;
    return {
      resolved: true,
      modelId: raw,
      canonicalId: aliased,
      source: "custom",
      provider: normCustom.provider || lookupCtx.providerHint || "custom",
      pricing: normCustom,
    };
  }

  // Step 6: Direct Lookup.
  const direct = lookupDirect(aliased, lookupCtx);
  if (direct) {
    return {
      resolved: true,
      modelId: raw,
      canonicalId: direct.canonicalId,
      source: direct.source,
      provider: direct.pricing.provider || lookupCtx.providerHint,
      pricing: direct.pricing,
    };
  }

  // Step 7: Fallback Erosion.
  // 7a. Generic router prefix strip (e.g. cx/gpt-5.5 -> gpt-5.5), re-checking blocklist!
  const erodedCandidates = [];
  if (aliased.includes("/")) {
    const tail = extractTailModel(aliased);
    if (ROUTING_LABEL_BLOCKLIST.has(tail)) {
      return {
        resolved: false,
        modelId: raw,
        canonicalId: null,
        source: null,
        provider: providerHint,
        reason: "routing_label_blocklist",
        pricing: null,
      };
    }
    const tailAliased = MODEL_ALIASES[tail] || tail;
    const tailDirect = lookupDirect(tailAliased, lookupCtx);
    if (tailDirect) {
      return {
        resolved: true,
        modelId: raw,
        canonicalId: tailDirect.canonicalId,
        source: tailDirect.source,
        provider: tailDirect.pricing.provider || lookupCtx.providerHint,
        pricing: tailDirect.pricing,
      };
    }
    erodedCandidates.push(tailAliased);
  }
  erodedCandidates.push(aliased);

  // 7b. Dated snapshot strip (-YYYY-MM-DD exact 11 chars, plus -YYYYMMDD for Anthropic snapshots).
  for (const base of [...erodedCandidates]) {
    let stripped = base;
    if (DATED_ISO_SUFFIX_RE.test(stripped)) {
      stripped = stripped.slice(0, -11);
    } else if (DATED_COMPACT_SUFFIX_RE.test(stripped)) {
      stripped = stripped.slice(0, -9);
    }
    if (stripped !== base && !ROUTING_LABEL_BLOCKLIST.has(extractTailModel(stripped))) {
      const dateHit = lookupDirect(stripped, lookupCtx);
      if (dateHit) {
        return {
          resolved: true,
          modelId: raw,
          canonicalId: dateHit.canonicalId,
          source: dateHit.source,
          provider: dateHit.pricing.provider || lookupCtx.providerHint,
          pricing: dateHit.pricing,
        };
      }
      erodedCandidates.push(stripped);
    }
  }

  // 7c. Claude modern version normalizer (claude-4-6-sonnet <-> claude-sonnet-4-6; never strips minor).
  for (const base of [...erodedCandidates]) {
    for (const variant of normalizeClaudeVersionVariants(extractTailModel(base))) {
      const hit = lookupDirect(variant, lookupCtx);
      if (hit) {
        return {
          resolved: true,
          modelId: raw,
          canonicalId: hit.canonicalId,
          source: hit.source,
          provider: hit.pricing.provider || lookupCtx.providerHint,
          pricing: hit.pricing,
        };
      }
      erodedCandidates.push(variant);
    }
  }

  // 7d. Progressive suffix stripping (up to 4 dash segments, live catalogs/baseline only, allowArchive: false).
  for (const base of [...new Set(erodedCandidates)]) {
    const suffixHit = trySuffixStrip(extractTailModel(base), lookupCtx);
    if (suffixHit) {
      return {
        resolved: true,
        modelId: raw,
        canonicalId: suffixHit.canonicalId,
        source: suffixHit.source,
        provider: suffixHit.pricing.provider || lookupCtx.providerHint,
        pricing: suffixHit.pricing,
      };
    }
  }

  // 7e. Progressive prefix stripping (up to 2 dash segments, retrying suffix strip on each).
  for (const base of [...new Set(erodedCandidates)]) {
    let current = extractTailModel(base);
    for (let step = 0; step < MAX_PREFIX_STRIP_SEGMENTS; step += 1) {
      const dashIdx = current.indexOf("-");
      if (dashIdx <= 0) break;
      const next = current.slice(dashIdx + 1);
      if (next.length < 2 || ROUTING_LABEL_BLOCKLIST.has(next)) break;
      const prefixDirect = lookupDirect(next, { ...lookupCtx, allowArchive: false });
      if (prefixDirect) {
        return {
          resolved: true,
          modelId: raw,
          canonicalId: prefixDirect.canonicalId,
          source: prefixDirect.source,
          provider: prefixDirect.pricing.provider || lookupCtx.providerHint,
          pricing: prefixDirect.pricing,
        };
      }
      const prefixSuffix = trySuffixStrip(next, lookupCtx);
      if (prefixSuffix) {
        return {
          resolved: true,
          modelId: raw,
          canonicalId: prefixSuffix.canonicalId,
          source: prefixSuffix.source,
          provider: prefixSuffix.pricing.provider || lookupCtx.providerHint,
          pricing: prefixSuffix.pricing,
        };
      }
      current = next;
    }
  }

  // 7f. Guarded fuzzy match.
  const fuzzyHit = tryFuzzyMatch(extractTailModel(erodedCandidates[0] || aliased), lookupCtx);
  if (fuzzyHit) {
    return {
      resolved: true,
      modelId: raw,
      canonicalId: fuzzyHit.canonicalId,
      source: fuzzyHit.source,
      provider: fuzzyHit.pricing.provider || lookupCtx.providerHint,
      pricing: fuzzyHit.pricing,
    };
  }

  return {
    resolved: false,
    modelId: raw,
    canonicalId: null,
    source: null,
    provider: lookupCtx.providerHint,
    reason: "unpriced_model",
    pricing: null,
  };
}

function normalizeUsageBuckets(usage, options = {}) {
  const inputIncludesCache = Boolean(options.inputIncludesCache ?? usage?.inputIncludesCache);
  const outputIncludesReasoning = Boolean(
    options.outputIncludesReasoning ?? usage?.outputIncludesReasoning,
  );

  const cacheRead = clampNonNeg(
    usage?.cacheRead ?? usage?.cacheReadTokens ?? usage?.cachedInputTokens ?? 0,
  );

  let cacheWrite5m = 0;
  let cacheWrite1h = 0;
  const rawTotalWrite = usage?.cacheWrite ?? usage?.cacheWriteTokens ?? usage?.cacheCreationTokens;
  if (rawTotalWrite !== undefined && rawTotalWrite !== null) {
    const totalWrite = clampNonNeg(rawTotalWrite);
    const raw1h = clampNonNeg(usage?.cacheWrite1h ?? usage?.cacheWrite1hTokens ?? 0);
    cacheWrite1h = clamp(raw1h, 0, totalWrite);
    cacheWrite5m = totalWrite - cacheWrite1h;
  } else {
    cacheWrite5m = clampNonNeg(usage?.cacheWrite5m ?? usage?.cacheWrite5mTokens ?? 0);
    cacheWrite1h = clampNonNeg(usage?.cacheWrite1h ?? usage?.cacheWrite1hTokens ?? 0);
  }
  const cacheWrite = cacheWrite5m + cacheWrite1h;

  const rawInput = clampNonNeg(usage?.input ?? usage?.inputTokens ?? usage?.cacheMiss ?? 0);
  const input = inputIncludesCache ? Math.max(0, rawInput - cacheRead - cacheWrite) : rawInput;

  const output = clampNonNeg(usage?.output ?? usage?.outputTokens ?? 0);
  const reasoning = outputIncludesReasoning
    ? 0
    : clampNonNeg(usage?.reasoning ?? usage?.reasoningTokens ?? usage?.reasoningOutputTokens ?? 0);
  const outputBillable = output + reasoning;

  const cacheReported =
    typeof usage?.cacheReported === "boolean"
      ? usage.cacheReported
      : usage?.cacheRead !== undefined ||
        usage?.cacheReadTokens !== undefined ||
        usage?.cachedInputTokens !== undefined ||
        usage?.cacheWrite !== undefined ||
        usage?.cacheWriteTokens !== undefined ||
        usage?.cacheCreationTokens !== undefined ||
        usage?.cacheWrite5m !== undefined ||
        usage?.cacheWrite1h !== undefined;

  return {
    input,
    output,
    reasoning,
    outputBillable,
    cacheRead,
    cacheWrite,
    cacheWrite5m,
    cacheWrite1h,
    cacheReported,
  };
}

function safeTierRate(tierValue, baseValue) {
  return isValidRate(tierValue) ? tierValue : baseValue;
}

function computeProgressiveBucketCost(tokens, baseRate, sortedTiers, field) {
  if (tokens <= 0 || baseRate === 0 && !sortedTiers.some((t) => isValidRate(t[field]) && t[field] > 0)) {
    return 0;
  }
  let remaining = tokens;
  let prevThreshold = 0;
  let currentRate = baseRate;
  let cost = 0;

  for (const tier of sortedTiers) {
    if (!Number.isFinite(tier.threshold) || tier.threshold <= prevThreshold) continue;
    const bandWidth = tier.threshold - prevThreshold;
    const inBand = Math.min(remaining, bandWidth);
    cost += inBand * currentRate;
    remaining -= inBand;
    prevThreshold = tier.threshold;
    currentRate = safeTierRate(tier[field], baseRate);
    if (remaining <= 0) break;
  }
  if (remaining > 0) {
    cost += remaining * currentRate;
  }
  return cost;
}

/**
 * Computes exact API equivalent cost in USD for a single usage record.
 * - Step 1: respects provider-reported cost (including explicit 0.0 when costSource === 'provider').
 * - Bills output + reasoning at output rate.
 * - Supports 5m vs 1h cache write tiers, request-wide promotion, and progressive long-context walk.
 */
export function computeTokenCost(usage = {}, options = {}) {
  const modelId = usage?.model ?? usage?.modelId ?? options?.modelId ?? "";
  const preferProviderCost = options.preferProviderCost !== false;

  // Step 1: Provider-reported cost is authoritative (including explicit 0.0 when source === 'provider').
  const reportedCost = usage?.costUsd ?? usage?.cost;
  if (preferProviderCost && typeof reportedCost === "number" && Number.isFinite(reportedCost)) {
    if (usage?.costSource === "provider" && reportedCost >= 0) {
      return {
        costUsd: reportedCost,
        costSource: "provider",
        resolved: true,
        modelId,
        canonicalId: modelId || null,
        pricing: null,
      };
    }
    if (!usage?.costSource && reportedCost > 0) {
      return {
        costUsd: reportedCost,
        costSource: "provider",
        resolved: true,
        modelId,
        canonicalId: modelId || null,
        pricing: null,
      };
    }
  }

  let pricing = options.pricing || null;
  let resolution = null;
  if (!pricing) {
    resolution = resolveModelPricing(modelId, options);
    if (!resolution.resolved || !resolution.pricing) {
      return {
        costUsd: null,
        costSource: "unpriced",
        resolved: false,
        modelId,
        canonicalId: null,
        reason: resolution.reason || "unpriced_model",
        pricing: null,
      };
    }
    pricing = resolution.pricing;
  }

  const buckets = normalizeUsageBuckets(usage, options);
  const applyLongContextTiers = options.applyLongContextTiers !== false;
  const baseInput = isValidRate(pricing.input) ? pricing.input : 0;
  const baseOutput = isValidRate(pricing.output) ? pricing.output : 0;
  const baseCacheRead = isValidRate(pricing.cacheRead) ? pricing.cacheRead : baseInput;
  const baseCacheWrite = isValidRate(pricing.cacheWrite) ? pricing.cacheWrite : baseInput;
  const baseCacheWrite1h = isValidRate(pricing.cacheWrite1h) ? pricing.cacheWrite1h : baseCacheWrite;

  // Request-wide tier promotion (e.g. Haiku 5.5 >100K, Gemini/Grok >200K, GPT-5.x >272K).
  const requestTiers =
    applyLongContextTiers && Array.isArray(pricing.requestTiers)
      ? [...pricing.requestTiers]
          .filter((t) => t && Number.isFinite(t.threshold) && t.threshold > 0)
          .sort((a, b) => a.threshold - b.threshold)
      : [];

  if (requestTiers.length > 0) {
    const promptTokens = buckets.input + buckets.cacheRead;
    let promoted = null;
    for (const tier of requestTiers) {
      if (promptTokens > tier.threshold) {
        promoted = tier;
      }
    }
    if (promoted) {
      const tierInput = safeTierRate(promoted.input, baseInput);
      const tierOutput = safeTierRate(promoted.output, baseOutput);
      const tierCacheRead = safeTierRate(promoted.cacheRead, baseCacheRead);
      const tierCacheWrite = safeTierRate(promoted.cacheWrite, baseCacheWrite);
      const tierCacheWrite1h = safeTierRate(promoted.cacheWrite1h, baseCacheWrite1h);
      const costUsd =
        (buckets.input * tierInput +
          buckets.outputBillable * tierOutput +
          buckets.cacheRead * tierCacheRead +
          buckets.cacheWrite5m * tierCacheWrite +
          buckets.cacheWrite1h * tierCacheWrite1h) /
        1_000_000;
      return {
        costUsd,
        costSource: resolution?.source || "pricing",
        resolved: true,
        modelId,
        canonicalId: resolution?.canonicalId || modelId || null,
        tierApplied: promoted.threshold,
        pricing,
      };
    }
  }

  // Progressive per-bucket long-context tiered walk (128K / 200K / 256K / 272K).
  const progressiveTiers =
    applyLongContextTiers && Array.isArray(pricing.progressiveTiers)
      ? [...pricing.progressiveTiers]
          .filter((t) => t && Number.isFinite(t.threshold) && t.threshold > 0)
          .sort((a, b) => a.threshold - b.threshold)
      : [];

  if (progressiveTiers.length > 0) {
    const rawTotal =
      computeProgressiveBucketCost(buckets.input, baseInput, progressiveTiers, "input") +
      computeProgressiveBucketCost(buckets.outputBillable, baseOutput, progressiveTiers, "output") +
      computeProgressiveBucketCost(buckets.cacheRead, baseCacheRead, progressiveTiers, "cacheRead") +
      computeProgressiveBucketCost(buckets.cacheWrite5m, baseCacheWrite, progressiveTiers, "cacheWrite") +
      computeProgressiveBucketCost(buckets.cacheWrite1h, baseCacheWrite1h, progressiveTiers, "cacheWrite1h");
    return {
      costUsd: rawTotal / 1_000_000,
      costSource: resolution?.source || "pricing",
      resolved: true,
      modelId,
      canonicalId: resolution?.canonicalId || modelId || null,
      pricing,
    };
  }

  const costUsd =
    (buckets.input * baseInput +
      buckets.outputBillable * baseOutput +
      buckets.cacheRead * baseCacheRead +
      buckets.cacheWrite5m * baseCacheWrite +
      buckets.cacheWrite1h * baseCacheWrite1h) /
    1_000_000;

  return {
    costUsd,
    costSource: resolution?.source || "pricing",
    resolved: true,
    modelId,
    canonicalId: resolution?.canonicalId || modelId || null,
    pricing,
  };
}

/**
 * Computes cache hit rate, gross cache read savings, and net cache savings (accounting for
 * 5m and 1h cache write surcharges). Returns strict nulls when cache isn't reported or model is unpriced.
 */
export function computeCacheSavings(usage = {}, pricingOrModel = null, options = {}) {
  const buckets = normalizeUsageBuckets(usage, options);

  const cacheNotReported =
    buckets.cacheRead === 0 && buckets.cacheWrite === 0 && !buckets.cacheReported;
  const promptDenominator = buckets.cacheRead + buckets.cacheWrite + buckets.input;
  const cacheHitRate = cacheNotReported
    ? null
    : promptDenominator > 0
      ? clamp(buckets.cacheRead / promptDenominator, 0, 1)
      : null;

  let pricing = null;
  if (typeof pricingOrModel === "string") {
    const res = resolveModelPricing(pricingOrModel, options);
    pricing = res.resolved ? res.pricing : null;
  } else if (pricingOrModel && typeof pricingOrModel === "object") {
    pricing = pricingOrModel.pricing ? pricingOrModel.pricing : pricingOrModel;
  } else if (usage?.model || usage?.modelId) {
    const res = resolveModelPricing(usage.model || usage.modelId, options);
    pricing = res.resolved ? res.pricing : null;
  }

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

function emptyPeriodSummary(periodId = null) {
  return {
    ...(periodId ? { periodId } : {}),
    costUsd: 0,
    grossCacheSavingsUsd: 0,
    netCacheSavingsUsd: 0,
    hasCacheSavings: false,
    cacheHitRate: null,
    totalTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheReported: false,
    models: [],
    unpricedModels: [],
  };
}

function summarizeEstimatePeriod(estimate, options) {
  const summary = emptyPeriodSummary(estimate?.periodId ?? null);
  if (!estimate || typeof estimate !== "object") return summary;

  const unpricedSet = new Set();
  const modelEntries = Array.isArray(estimate.models) ? estimate.models : [];

  for (const model of modelEntries) {
    if (!model || typeof model !== "object") continue;
    const modelLabel = String(model.model || model.label || model.id || "").trim();
    const usesBurnRingsInclusiveInput =
      model.input === undefined && model.inputTokens !== undefined;
    const usesBurnRingsInclusiveOutput =
      model.output === undefined && model.outputTokens !== undefined;

    const bucketOpts = {
      ...options,
      inputIncludesCache:
        model.inputIncludesCache ?? usesBurnRingsInclusiveInput,
      outputIncludesReasoning:
        model.outputIncludesReasoning ?? usesBurnRingsInclusiveOutput,
    };

    const buckets = normalizeUsageBuckets(model, bucketOpts);
    const totalTokens = clampNonNeg(
      model.estimatedTokens ??
        model.totalTokens ??
        buckets.input + buckets.cacheRead + buckets.cacheWrite + buckets.outputBillable,
    );

    const resolution = resolveModelPricing(modelLabel, options);
    const costResult = computeTokenCost(
      { ...model, model: modelLabel },
      {
        ...bucketOpts,
        // Aggregated period totals span many turns; avoid falsely promoting multi-turn sums into long-context tiers.
        applyLongContextTiers: options.applyLongContextTiers ?? false,
        pricing: resolution.resolved ? resolution.pricing : undefined,
      },
    );
    const savingsResult = computeCacheSavings(
      { ...model, model: modelLabel },
      resolution.resolved ? resolution.pricing : null,
      bucketOpts,
    );

    if (!costResult.resolved) {
      if (modelLabel) unpricedSet.add(modelLabel);
    } else if (costResult.costUsd !== null) {
      summary.costUsd += costResult.costUsd;
    }

    if (savingsResult.grossCacheSavingsUsd !== null) {
      summary.grossCacheSavingsUsd += savingsResult.grossCacheSavingsUsd;
      summary.hasCacheSavings = true;
    }
    if (savingsResult.netCacheSavingsUsd !== null) {
      summary.netCacheSavingsUsd += savingsResult.netCacheSavingsUsd;
      summary.hasCacheSavings = true;
    }

    summary.totalTokens += totalTokens;
    summary.cachedTokens += buckets.cacheRead;
    summary.cacheWriteTokens += buckets.cacheWrite;
    summary.uncachedInputTokens += buckets.input;
    summary.outputTokens += buckets.outputBillable;
    if (buckets.cacheReported) summary.cacheReported = true;

    summary.models.push({
      model: modelLabel,
      canonicalId: resolution.canonicalId,
      pricingSource: costResult.costSource,
      resolved: costResult.resolved,
      totalTokens,
      inputTokens: buckets.input,
      outputTokens: buckets.outputBillable,
      cacheReadTokens: buckets.cacheRead,
      cacheWriteTokens: buckets.cacheWrite,
      costUsd: costResult.costUsd,
      grossCacheSavingsUsd: savingsResult.grossCacheSavingsUsd,
      netCacheSavingsUsd: savingsResult.netCacheSavingsUsd,
      cacheHitRate: savingsResult.cacheHitRate,
    });
  }

  const promptDenom =
    summary.cachedTokens + summary.cacheWriteTokens + summary.uncachedInputTokens;
  if (summary.cacheReported && promptDenom > 0) {
    summary.cacheHitRate = clamp(summary.cachedTokens / promptDenom, 0, 1);
  }
  if (!summary.hasCacheSavings) {
    summary.grossCacheSavingsUsd = null;
    summary.netCacheSavingsUsd = null;
  }
  summary.unpricedModels = [...unpricedSet].sort();
  return summary;
}

function accumulateFleetPeriod(target, source, fleetModelMap, unpricedSet) {
  target.costUsd += source.costUsd;
  target.totalTokens += source.totalTokens;
  target.cachedTokens += source.cachedTokens;
  target.cacheWriteTokens += source.cacheWriteTokens;
  target.uncachedInputTokens += source.uncachedInputTokens;
  target.outputTokens += source.outputTokens;
  if (source.cacheReported) target.cacheReported = true;
  if (source.hasCacheSavings) {
    if (!target.hasCacheSavings) {
      target.grossCacheSavingsUsd = 0;
      target.netCacheSavingsUsd = 0;
      target.hasCacheSavings = true;
    }
    target.grossCacheSavingsUsd += source.grossCacheSavingsUsd ?? 0;
    target.netCacheSavingsUsd += source.netCacheSavingsUsd ?? 0;
  }
  for (const name of source.unpricedModels) {
    unpricedSet.add(name);
  }
  for (const m of source.models) {
    const key = m.canonicalId || m.model;
    if (!key) continue;
    const agg = fleetModelMap.get(key) || {
      model: key,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      grossCacheSavingsUsd: 0,
      netCacheSavingsUsd: 0,
      hasCacheSavings: false,
      resolved: m.resolved,
    };
    agg.totalTokens += m.totalTokens;
    agg.inputTokens += m.inputTokens;
    agg.outputTokens += m.outputTokens;
    agg.cacheReadTokens += m.cacheReadTokens;
    agg.cacheWriteTokens += m.cacheWriteTokens;
    if (m.costUsd !== null) agg.costUsd += m.costUsd;
    if (m.grossCacheSavingsUsd !== null) {
      agg.grossCacheSavingsUsd += m.grossCacheSavingsUsd;
      agg.hasCacheSavings = true;
    }
    if (m.netCacheSavingsUsd !== null) {
      agg.netCacheSavingsUsd += m.netCacheSavingsUsd;
      agg.hasCacheSavings = true;
    }
    agg.resolved = agg.resolved || m.resolved;
    fleetModelMap.set(key, agg);
  }
}

function finalizeFleetPeriod(period, modelMap) {
  const promptDenom = period.cachedTokens + period.cacheWriteTokens + period.uncachedInputTokens;
  period.cacheHitRate =
    period.cacheReported && promptDenom > 0
      ? clamp(period.cachedTokens / promptDenom, 0, 1)
      : null;
  if (!period.hasCacheSavings) {
    period.grossCacheSavingsUsd = null;
    period.netCacheSavingsUsd = null;
  }
  const models = [...modelMap.values()]
    .map((m) => {
      const denom = m.cacheReadTokens + m.cacheWriteTokens + m.inputTokens;
      return {
        model: m.model,
        resolved: m.resolved,
        totalTokens: m.totalTokens,
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        cacheReadTokens: m.cacheReadTokens,
        cacheWriteTokens: m.cacheWriteTokens,
        costUsd: m.resolved ? m.costUsd : null,
        grossCacheSavingsUsd: m.hasCacheSavings ? m.grossCacheSavingsUsd : null,
        netCacheSavingsUsd: m.hasCacheSavings ? m.netCacheSavingsUsd : null,
        cacheHitRate: m.hasCacheSavings && denom > 0 ? clamp(m.cacheReadTokens / denom, 0, 1) : null,
      };
    })
    .sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.totalTokens - a.totalTokens);
  period.models = models;
  return period;
}

/**
 * Summarizes API equivalent cost, gross/net cache savings, cache hit rate, and unpriced models
 * across BurnRings' `latest.providers` array for both `today` and `weekly` (weekly_cycle / rolling_7d).
 */
export function summarizeProvidersCost(providers = [], options = {}) {
  const list = Array.isArray(providers) ? providers : [];
  const providerSummaries = [];
  const byProvider = {};
  const todayFleet = emptyPeriodSummary("today");
  const weeklyFleet = emptyPeriodSummary("weekly");
  const todayModelMap = new Map();
  const weeklyModelMap = new Map();
  const unpricedSet = new Set();

  for (const provider of list) {
    if (!provider || typeof provider !== "object") continue;
    const estimates = Array.isArray(provider.tokenEstimates)
      ? provider.tokenEstimates
      : provider.tokenUsage
        ? [provider.tokenUsage]
        : [];
    const todayEstimate =
      estimates.find((e) => e?.periodId === "today") ||
      (provider.tokenUsage?.periodId === "today" ? provider.tokenUsage : null);
    const weeklyEstimate =
      estimates.find((e) => e?.periodId === "weekly_cycle") ||
      estimates.find((e) => e?.periodId === "rolling_7d") ||
      null;

    const today = summarizeEstimatePeriod(todayEstimate, options);
    const weekly = summarizeEstimatePeriod(weeklyEstimate, options);

    accumulateFleetPeriod(todayFleet, today, todayModelMap, unpricedSet);
    accumulateFleetPeriod(weeklyFleet, weekly, weeklyModelMap, unpricedSet);

    const providerUnpriced = [...new Set([...today.unpricedModels, ...weekly.unpricedModels])].sort();
    const entry = {
      id: provider.id,
      name: provider.name ?? provider.id,
      today,
      weekly,
      unpricedModels: providerUnpriced,
    };
    providerSummaries.push(entry);
    if (typeof provider.id === "string" && provider.id) {
      byProvider[provider.id] = entry;
    }
  }

  finalizeFleetPeriod(todayFleet, todayModelMap);
  finalizeFleetPeriod(weeklyFleet, weeklyModelMap);
  const unpricedModels = [...unpricedSet].sort();
  todayFleet.unpricedModels = unpricedModels;
  weeklyFleet.unpricedModels = unpricedModels;

  return {
    providers: providerSummaries,
    byProvider,
    models: {
      today: todayFleet.models,
      weekly: weeklyFleet.models,
    },
    totals: {
      today: {
        costUsd: todayFleet.costUsd,
        grossCacheSavingsUsd: todayFleet.grossCacheSavingsUsd,
        netCacheSavingsUsd: todayFleet.netCacheSavingsUsd,
        cacheHitRate: todayFleet.cacheHitRate,
        totalTokens: todayFleet.totalTokens,
      },
      weekly: {
        costUsd: weeklyFleet.costUsd,
        grossCacheSavingsUsd: weeklyFleet.grossCacheSavingsUsd,
        netCacheSavingsUsd: weeklyFleet.netCacheSavingsUsd,
        cacheHitRate: weeklyFleet.cacheHitRate,
        totalTokens: weeklyFleet.totalTokens,
      },
    },
    unpricedModels,
  };
}
