import { useEffect, useState } from "react";

const PREFERENCE_KEY = "ai-usage-dashboard.preferences.v1";
export const WARNING_LEVELS = [60, 70, 80];

type DashboardPreferences = {
  warningThreshold: number;
  hiddenProviders: string[];
  shortcutsEnabled: boolean;
};

function savePreferences(next: DashboardPreferences) {
  try {
    window.localStorage.setItem(PREFERENCE_KEY, JSON.stringify(next));
  } catch {
    // Storage is full or blocked: the choice still holds until the page closes.
  }
}

/** Browser-local display preferences, persisted in localStorage. */
export function usePreferences() {
  const [warningThreshold, setWarningThreshold] = useState(70);
  const [hiddenProviders, setHiddenProviders] = useState<string[]>([]);
  const [shortcutsEnabled, setShortcutsEnabled] = useState(true);

  useEffect(() => {
    function readStored() {
      try {
        const preferences = JSON.parse(
          window.localStorage.getItem(PREFERENCE_KEY) || "{}",
        ) as Partial<DashboardPreferences>;
        if (WARNING_LEVELS.includes(Number(preferences.warningThreshold))) {
          setWarningThreshold(Number(preferences.warningThreshold));
        }
        if (Array.isArray(preferences.hiddenProviders)) {
          setHiddenProviders(
            preferences.hiddenProviders.filter(
              (value): value is string => typeof value === "string",
            ),
          );
        }
        setShortcutsEnabled(preferences.shortcutsEnabled !== false);
      } catch {
        // Invalid local preferences should not block live usage data.
      }
    }
    // Defer the localStorage read past hydration so the server-rendered
    // defaults never disagree with the first client render.
    const initialTimer = window.setTimeout(readStored, 0);
    // Another tab saved: follow it, or this tab's next save would put its own
    // older choices back over that one.
    const followOtherTab = (event: StorageEvent) => {
      if (event.key === PREFERENCE_KEY) readStored();
    };
    window.addEventListener("storage", followOtherTab);
    return () => {
      window.clearTimeout(initialTimer);
      window.removeEventListener("storage", followOtherTab);
    };
  }, []);

  function chooseWarningThreshold(value: number) {
    setWarningThreshold(value);
    savePreferences({ warningThreshold: value, hiddenProviders, shortcutsEnabled });
  }

  function toggleProvider(providerId: string) {
    const next = hiddenProviders.includes(providerId)
      ? hiddenProviders.filter((id) => id !== providerId)
      : [...hiddenProviders, providerId];
    setHiddenProviders(next);
    savePreferences({ warningThreshold, hiddenProviders: next, shortcutsEnabled });
  }

  function toggleShortcuts(enabled: boolean) {
    setShortcutsEnabled(enabled);
    savePreferences({ warningThreshold, hiddenProviders, shortcutsEnabled: enabled });
  }

  return {
    warningThreshold,
    hiddenProviders,
    shortcutsEnabled,
    chooseWarningThreshold,
    toggleProvider,
    toggleShortcuts,
  };
}
