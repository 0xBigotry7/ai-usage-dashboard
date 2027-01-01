/**
 * Shared shapes of the sanitized usage payload that flows from the collector
 * and cloud sync into the dashboard client.
 *
 * This module is types-only (no React, no runtime code) so it can be imported
 * from worker/API-route code and client components alike. The runtime
 * validator that produces these shapes from untrusted input lives in
 * lib/remote-usage.ts.
 */

export type WindowUsage = {
  id: string;
  label: string;
  durationSeconds: number | null;
  usedPercent: number | null;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  resetsAt: string | null;
  resetDate?: string;
  /** Local billing boundaries are omitted from remote snapshots. */
  cycleStartAt?: string;
  cycleSource?: string;
  /** Set where one card holds separate pools of limits (Antigravity). */
  group?: string;
  groupBrand?: string;
  groupRank?: number;
};

export type ModelTokenUsage = {
  id: string;
  label: string;
  windowId?: string;
  usedPercent?: number;
  capacityTokens?: number;
  estimatedTokens: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  requestCount?: number;
  countedInTotal: boolean;
};

export type TokenUsage = {
  basis: "quota_percentage" | "session_logs" | "synced_logs" | "api_usage";
  periodId?: "today" | "weekly_cycle" | "rolling_7d" | "last_7_days" | "weekly_quota";
  scope?: "local_device" | "synced_device" | "account" | "calibrated_quota";
  estimated: boolean;
  totalTokens: number;
  capacityTokens?: number;
  usedPercent?: number;
  windowId?: string;
  periodSeconds?: number;
  periodStartAt?: string | null;
  sessionCount?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  requestCount?: number;
  models: ModelTokenUsage[];
  assumption: string;
  /** Why a count from logs is marked "≈": what could not be read. */
  coverageNote?: string;
};

/**
 * What a prepaid balance lost over the readings the collector kept, and the
 * pace that implies. `amount` is observed; `perDay` and `runwayDays` are
 * projections and stay null until the readings span a full day.
 */
export type BalanceSpend = {
  amount: number;
  unit: string;
  /** Time of the first reading the amount is counted from. */
  since: string;
  /** Span from that first reading to the latest one. */
  periodSeconds: number;
  perDay: number | null;
  runwayDays: number | null;
  estimated: true;
};

export type Provider = {
  id: string;
  name: string;
  shortName: string;
  accent: string;
  /** "waiting": the first reading is still being taken; local clients only. */
  state: "ready" | "waiting" | "needs_configuration" | "auth_error" | "error";
  /**
   * Set for pay-as-you-go sources: a balance with no total and no reset,
   * listed apart from the subscription cards.
   */
  billing?: "prepaid";
  plan: string | null;
  source: string;
  sourceKind?: string;
  sourceName?: string;
  accountAlias?: string;
  historyOnly?: boolean;
  attentionAfterSeconds?: number;
  /** Nobody here asks for this reading; its own tool brings the next one. */
  passive?: boolean;
  /**
   * When the reading was taken, never when it was last polled or relayed.
   * Every client decides staleness from this, so a fallback or cached
   * reading must keep its original time. Empty when no reading exists.
   */
  updatedAt: string;
  windows: WindowUsage[];
  balance: {
    label: string;
    value: number;
    unit: string;
    approximate?: boolean;
  } | null;
  /** Prepaid sources only; null until two balance readings exist. */
  spend?: BalanceSpend | null;
  message: string | null;
  usageDetails?: { label: string; value: string }[];
  readings?: ProviderReading[];
  tokenUsage: TokenUsage | null;
  tokenEstimates?: TokenUsage[];
};

export type ProviderReading = {
  id: string;
  name: string;
  scope: string;
  updatedAt: string | null;
  windows: WindowUsage[];
  details: { label: string; value: string }[];
  message: string | null;
};

export type UsagePayload = {
  desktopShortcuts?: { gemini?: boolean; muse?: boolean };
  /** Null until the collector publishes its first snapshot. */
  generatedAt: string | null;
  collector: {
    host?: string;
    version: string;
    state: "online" | "attention" | "starting" | "error";
    startedAt: string | null;
    /** Local collectors may publish some providers before all have answered. */
    initializing?: boolean;
    /** With `error`: why the collector reads no source. */
    message?: string;
  };
  providers: Provider[];
};

export type HistoryPoint = {
  providerId: string;
  windowId: string;
  usedPercent: number | null;
  capturedAt: string;
};
