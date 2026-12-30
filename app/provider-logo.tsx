import palette from "../public/brands/palette.json";
import type { CSSProperties } from "react";
import { sourceOf } from "../lib/provider-selectors";

type ProviderIdentity = {
  id: string;
  name: string;
  shortName: string;
  accent: string;
};

const BRAND_ASSETS: Record<string, string> = {
  codex: "/brands/codex.svg",
  claude: "/brands/claude.svg",
  "claude-fable": "/brands/claude.svg",
  "openai-api": "/brands/openai.svg",
  kimi: "/brands/kimi.svg",
  deepseek: "/brands/deepseek.svg",
  openrouter: "/brands/openrouter.svg",
  "opencode-go": "/brands/opencode.svg",
  "opencode-local": "/brands/opencode.svg",
  "github-copilot": "/brands/githubcopilot.svg",
  // Grok Build keeps the mark of the desktop app it absorbed.
  grok: "/brands/cursor.svg",
  antigravity: "/brands/antigravity-mark.svg",
  gemini: "/brands/gemini.svg",
  "gemini-cli": "/brands/gemini.svg",
  zai: "/brands/zai.svg",
  minimax: "/brands/minimax.svg",
  volcengine: "/brands/volcengine.svg",
  alibaba: "/brands/alibaba.svg",
  relay: "/brands/relay.svg",
  "qwen-code": "/brands/qwen.svg",
  "command-code": "/brands/commandcode.svg",
  mcode: "/brands/minimax.svg",
};

/**
 * A provider's color, from the palette shared with the macOS app. The collector
 * sends one too; it is used for sources the palette does not know.
 */
export function brandAccent(provider: Pick<ProviderIdentity, "id" | "accent">) {
  return (palette as Record<string, string[]>)[sourceOf(provider.id)]?.[0] ?? provider.accent;
}

/**
 * The brand mark, or the short name on the accent color when there is none.
 * Always drawn beside the source's name, so it is hidden from screen readers:
 * they would read the name twice.
 */
export function ProviderLogo({
  provider,
  className = "",
}: {
  provider: ProviderIdentity;
  className?: string;
}) {
  const asset = BRAND_ASSETS[sourceOf(provider.id)];
  const style = {
    "--provider-accent": brandAccent(provider),
    ...(asset ? { "--provider-logo": `url("${asset}")` } : {}),
  } as CSSProperties;

  return (
    <span
      className={`provider-logo ${asset ? "provider-logo--asset" : "provider-logo--fallback"} ${className}`}
      style={style}
      aria-hidden="true"
    >
      {asset ? <i aria-hidden="true" /> : provider.shortName}
    </span>
  );
}
