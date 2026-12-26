import { useCallback, useEffect, useRef, useState } from "react";

const PREFERENCE_KEY = "ai-usage-dashboard.preferences.v1";
export const WARNING_LEVELS = [60, 70, 80, 90];
const MAX_HIDDEN_PROVIDERS = 128;

export type DashboardPreferences = {
  warningThreshold: number;
  hiddenProviders: string[];
  shortcutsEnabled: boolean;
  showPace: boolean;
};

const DEFAULT_PREFERENCES: DashboardPreferences = {
  warningThreshold: 70,
  hiddenProviders: [],
  shortcutsEnabled: true,
  showPace: true,
};

/**
 * Parses and validates serialized preferences, falling back field-by-field to
 * safe defaults so corrupted, hostile, or cleared localStorage never breaks
 * the dashboard.
 */
export function parseStoredPreferences(raw: string | null): DashboardPreferences {
  if (!raw) return DEFAULT_PREFERENCES;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_PREFERENCES;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return DEFAULT_PREFERENCES;
  }
  const input = parsed as Record<string, unknown>;
  const warningThreshold =
    typeof input.warningThreshold === "number" &&
    WARNING_LEVELS.includes(input.warningThreshold)
      ? input.warningThreshold
      : DEFAULT_PREFERENCES.warningThreshold;

  const hiddenProviders: string[] = [];
  if (Array.isArray(input.hiddenProviders)) {
    const seen = new Set<string>();
    for (const value of input.hiddenProviders) {
      if (hiddenProviders.length >= MAX_HIDDEN_PROVIDERS) break;
      if (typeof value !== "string" || !value || seen.has(value)) continue;
      seen.add(value);
      hiddenProviders.push(value);
    }
  }

  return {
    warningThreshold,
    hiddenProviders,
    showPace:
      typeof input.showPace === "boolean"
        ? input.showPace
        : DEFAULT_PREFERENCES.showPace,
    shortcutsEnabled:
      typeof input.shortcutsEnabled === "boolean"
        ? input.shortcutsEnabled
        : DEFAULT_PREFERENCES.shortcutsEnabled,
  };
}

function readStoredPreferences(): DashboardPreferences {
  try {
    return parseStoredPreferences(window.localStorage.getItem(PREFERENCE_KEY));
  } catch {
    // Storage is blocked (for example Safari private / restricted mode).
    return DEFAULT_PREFERENCES;
  }
}

function savePreferences(next: DashboardPreferences) {
  try {
    window.localStorage.setItem(PREFERENCE_KEY, JSON.stringify(next));
  } catch {
    // Storage is full or blocked: the choice still holds until the page closes.
  }
}

/** Browser-local display preferences, persisted in localStorage. */
export function usePreferences() {
  const [preferences, setPreferences] =
    useState<DashboardPreferences>(DEFAULT_PREFERENCES);
  const preferencesRef = useRef<DashboardPreferences>(DEFAULT_PREFERENCES);
  const hydratedRef = useRef(false);

  useEffect(() => {
    function syncFromStorage(force: boolean) {
      if (!force && hydratedRef.current) return;
      hydratedRef.current = true;
      const next = readStoredPreferences();
      preferencesRef.current = next;
      setPreferences(next);
    }
    // Defer the localStorage read past hydration so the server-rendered
    // defaults never disagree with the first client render.
    const initialTimer = window.setTimeout(() => syncFromStorage(false), 0);
    // Another tab saved or cleared storage: follow it, or this tab's next save
    // would put its own older choices back over that one.
    const followOtherTab = (event: StorageEvent) => {
      try {
        if (event.storageArea && event.storageArea !== window.localStorage) {
          return;
        }
      } catch {
        return;
      }
      if (event.key === null || event.key === PREFERENCE_KEY) {
        syncFromStorage(true);
      }
    };
    window.addEventListener("storage", followOtherTab);
    return () => {
      window.clearTimeout(initialTimer);
      window.removeEventListener("storage", followOtherTab);
    };
  }, []);

  const updatePreferences = useCallback(
    (updater: (current: DashboardPreferences) => DashboardPreferences) => {
      if (!hydratedRef.current) {
        hydratedRef.current = true;
        preferencesRef.current = readStoredPreferences();
      }
      const next = updater(preferencesRef.current);
      if (next === preferencesRef.current) return;
      preferencesRef.current = next;
      setPreferences(next);
      savePreferences(next);
    },
    [],
  );

  const chooseWarningThreshold = useCallback(
    (value: number) => {
      if (!WARNING_LEVELS.includes(value)) return;
      updatePreferences((current) => ({
        ...current,
        warningThreshold: value,
      }));
    },
    [updatePreferences],
  );

  const toggleProvider = useCallback(
    (providerId: string) => {
      if (!providerId) return;
      updatePreferences((current) => ({
        ...current,
        hiddenProviders: current.hiddenProviders.includes(providerId)
          ? current.hiddenProviders.filter((id) => id !== providerId)
          : [...current.hiddenProviders, providerId],
      }));
    },
    [updatePreferences],
  );

  const toggleShortcuts = useCallback(
    (enabled: boolean) => {
      updatePreferences((current) => ({
        ...current,
        shortcutsEnabled: enabled,
      }));
    },
    [updatePreferences],
  );

  const togglePace = useCallback(
    (enabled: boolean) => {
      updatePreferences((current) => ({
        ...current,
        showPace: enabled,
      }));
    },
    [updatePreferences],
  );

  return {
    showPace: preferences.showPace,
    togglePace,
    warningThreshold: preferences.warningThreshold,
    hiddenProviders: preferences.hiddenProviders,
    shortcutsEnabled: preferences.shortcutsEnabled,
    chooseWarningThreshold,
    toggleProvider,
    toggleShortcuts,
  };
}
