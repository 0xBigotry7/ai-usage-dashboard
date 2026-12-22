import { useEffect } from "react";

/**
 * Global keyboard shortcuts: R refreshes, D goes to the other view, and ","
 * toggles the Manage panel, which only the main view has. Ignored while typing
 * or when a modifier key is held.
 */
export function useDashboardShortcuts({
  displayMode,
  onRefresh,
  onToggleControls,
}: {
  displayMode: boolean;
  onRefresh: () => void;
  onToggleControls: () => void;
}) {
  useEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const isTyping =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable;
      if (isTyping || event.metaKey || event.ctrlKey || event.altKey) return;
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
  }, [displayMode, onRefresh, onToggleControls]);
}
