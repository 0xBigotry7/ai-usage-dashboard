import { useEffect } from "react";

const EDITABLE_SELECTOR =
  '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"], [role="searchbox"], [role="combobox"]';

type ElementLike = {
  nodeType?: number;
  parentElement?: ElementLike | null;
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
};

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const candidate = target as ElementLike;
  const element =
    candidate.nodeType === 3 ? candidate.parentElement : candidate;
  if (!element) return false;
  const tagName =
    typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
  // A checkbox takes no text: a shortcut still works after ticking one.
  if (tagName === "INPUT") {
    const type =
      typeof element.type === "string" ? element.type.toLowerCase() : "";
    return type !== "checkbox";
  }
  if (tagName === "TEXTAREA" || tagName === "SELECT") return true;
  if (element.isContentEditable) return true;
  if (typeof element.getAttribute === "function") {
    const role = element.getAttribute("role");
    if (role === "textbox" || role === "searchbox" || role === "combobox") {
      return true;
    }
  }
  if (typeof element.closest === "function") {
    return Boolean(element.closest(EDITABLE_SELECTOR));
  }
  return false;
}

/**
 * Global keyboard shortcuts: R refreshes, D goes to the other view, M / ","
 * toggles the Manage panel, and "?" opens the Manage / shortcuts panel on the
 * main view. Ignored while typing, when a modifier key is held (except Shift
 * for "?"), and while a key is held down: a single-letter shortcut fires far
 * more easily by accident than a chord. Manage can turn them off.
 */
export function useDashboardShortcuts({
  enabled,
  displayMode,
  onRefresh,
  onToggleControls,
  onOpenControls,
}: {
  enabled: boolean;
  displayMode: boolean;
  onRefresh: () => void;
  onToggleControls: () => void;
  onOpenControls?: () => void;
}) {
  useEffect(() => {
    if (!enabled) return;
    function handleShortcut(event: KeyboardEvent) {
      const composedTarget =
        typeof event.composedPath === "function"
          ? event.composedPath()[0] ?? null
          : null;
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        typeof event.key !== "string" ||
        isEditableTarget(event.target) ||
        (composedTarget !== event.target && isEditableTarget(composedTarget)) ||
        event.repeat ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        (event.shiftKey && event.key !== "?")
      ) {
        return;
      }
      if (event.key === "?" && !displayMode) {
        event.preventDefault();
        (onOpenControls ?? onToggleControls)();
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "r") {
        event.preventDefault();
        onRefresh();
      } else if (key === "d") {
        event.preventDefault();
        window.location.href = displayMode ? "/" : "/display";
      } else if ((key === "m" || event.key === ",") && !displayMode) {
        event.preventDefault();
        onToggleControls();
      }
    }
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [enabled, displayMode, onRefresh, onToggleControls, onOpenControls]);
}
