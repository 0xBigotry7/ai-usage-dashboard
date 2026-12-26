import { useEffect } from "react";
import { brandAccent } from "../provider-logo";
import type { Provider } from "../../lib/usage-types";
import { WARNING_LEVELS } from "../hooks/use-preferences";

/**
 * The Manage panel: which providers to show, when to call one low, whether the
 * single-key shortcuts work, and, on this computer, whether the League has a
 * button. A hosted copy offers its sign-out here instead.
 */
export function ControlDock({
  providers,
  hiddenProviders,
  warningThreshold,
  riskCount,
  onToggleProvider,
  onChooseWarningThreshold,
  shortcutsEnabled,
  showPace,
  onTogglePace,
  onToggleShortcuts,
  leagueEnabled,
  leagueDownloadsLeftOn,
  onToggleLeague,
  onSignOut,
  onClose,
}: {
  providers: Provider[];
  hiddenProviders: string[];
  warningThreshold: number;
  riskCount: number;
  onToggleProvider: (providerId: string) => void;
  onChooseWarningThreshold: (value: number) => void;
  shortcutsEnabled: boolean;
  showPace: boolean;
  onTogglePace: (enabled: boolean) => void;
  onToggleShortcuts: (enabled: boolean) => void;
  /** Undefined where there is no League to show: on a hosted copy. */
  leagueEnabled: boolean | undefined;
  /** Switching the League off could not stop the collector's downloads. */
  leagueDownloadsLeftOn: boolean;
  onToggleLeague: (enabled: boolean) => void;
  /** Hosted copy only. */
  onSignOut: (() => void) | undefined;
  onClose: () => void;
}) {
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  return (
    <section
      className="control-dock"
      id="dashboard-controls"
      aria-label="Dashboard display settings"
    >
      <div className="control-dock__group">
        <span className="eyebrow">Providers</span>
        <div className="provider-toggles">
          {providers.map((provider) => {
            const visible = !hiddenProviders.includes(provider.id);
            return (
              <button
                key={provider.id}
                className={visible ? "is-active" : ""}
                type="button"
                onClick={() => onToggleProvider(provider.id)}
                aria-pressed={visible}
                title={provider.name}
              >
                <i style={{ background: brandAccent(provider) }} />
                {provider.name}
              </button>
            );
          })}
        </div>
        {providers.length ? null : <small>No sources to show yet.</small>}
      </div>
      <div className="control-dock__group control-dock__threshold">
        <span className="eyebrow">Warn when used reaches</span>
        <div>
          {WARNING_LEVELS.map((value) => (
            <button
              key={value}
              className={warningThreshold === value ? "is-active" : ""}
              type="button"
              onClick={() => onChooseWarningThreshold(value)}
              aria-pressed={warningThreshold === value}
            >
              {value}%
            </button>
          ))}
        </div>
        <small>
          {riskCount
            ? `${riskCount} provider${
                riskCount > 1 ? "s" : ""
              } at the warning threshold`
            : "No providers at the warning threshold"}
        </small>
      </div>
      <div className="control-dock__shortcuts">
        <span className="eyebrow">Display</span>
        <div className="control-dock__switches">
          <label className="control-dock__switch">
            <input type="checkbox" checked={showPace} onChange={(event) => onTogglePace(event.target.checked)} />
            Time markers on rings
          </label>
          <label className="control-dock__switch">
            <input
              type="checkbox"
              checked={shortcutsEnabled}
              onChange={(event) => onToggleShortcuts(event.target.checked)}
            />
            Keyboard shortcuts
          </label>
        </div>
        <p>
          <kbd>R</kbd> refresh <kbd>D</kbd> display view{" "}
          <kbd>M</kbd> <kbd>,</kbd> <kbd>?</kbd> manage
        </p>
        <small>Display preferences are stored only in this browser.</small>
      </div>
      {leagueEnabled === undefined ? null : (
        <div className="control-dock__footer">
          <label className="control-dock__switch">
            <input
              type="checkbox"
              checked={leagueEnabled}
              onChange={(event) => onToggleLeague(event.target.checked)}
            />
            Show AI Usage League
          </label>
          <small>
            Needs the collector on this computer. The League asks before it
            downloads public standings from tokscale.ai, viberank.app and
            clawdboard.ai once a day; switching it off here asks the collector
            to stop that. Nothing is submitted automatically.
          </small>
          {leagueDownloadsLeftOn ? (
            <small className="control-dock__warning" role="status">
              The collector could not be told to stop the daily downloads.
              Switch the League on again and pause them under Global board ›
              Download settings.
            </small>
          ) : null}
        </div>
      )}
      {onSignOut ? (
        <div className="control-dock__footer">
          <button type="button" onClick={onSignOut}>
            Sign out
          </button>
          <small>
            Signs out this browser. Other devices stay signed in until the
            view code is changed.
          </small>
        </div>
      ) : null}
    </section>
  );
}
