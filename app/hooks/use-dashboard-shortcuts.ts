import { useEffect } from "react";

/**
 * Global keyboard shortcuts: R refreshes, D goes to the other view, and ","
 * toggles the Manage panel, which only the main view has. Ignored while typing,
 * when a modifier key is held, and while a key is held down: a single-letter
 * shortcut fires far more easily by accident than a chord. Manage can turn
 * them off.
 */
export function useDashboardShortcuts({
  enabled,
  displayMode,
  onRefresh,
  onToggleControls,
}: {
  enabled: boolean;
  displayMode: boolean;
  onRefresh: () => void;
  onToggleControls: () => void;
}) {
  useEffect(() => {
    if (!enabled) return;
    function handleShortcut(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const isTyping =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable;
      if (
        isTyping ||
        event.repeat ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey
      ) {
        return;
      }
      if (event.key.toLowerCase() === "r") {
        onRefresh();
      }
      if (event.key.toLowerCase() === "d") {
        window.location.href = displayMode ? "/" : "/display";
      }
      if (event.key === "," && !displayMode) {
        onToggleControls();
      }
    }
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [enabled, displayMode, onRefresh, onToggleControls]);
}
