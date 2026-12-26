import { memo } from "react";
import { version as DASHBOARD_VERSION } from "../../package.json";

/**
 * Version line. On this computer it is the collector's; a hosted copy knows
 * only its own. Until a collector has answered, it is the page's own version
 * and says so.
 */
export const DashboardFooter = memo(function DashboardFooter({
  version,
  hosted,
  shortcutsEnabled = false,
}: {
  version: string | undefined;
  hosted: boolean;
  shortcutsEnabled?: boolean;
}) {
  return (
    <footer className="dashboard-footer">
      <p>
        <span className="dashboard-footer__dot" aria-hidden="true" />
        Usage layers are never summed · missing observations labeled as such
      </p>
      {shortcutsEnabled ? (
        <p className="dashboard-footer__shortcuts" aria-label="Keyboard shortcuts">
          <span><kbd>R</kbd> Refresh</span>{" "}
          <i aria-hidden="true">·</i>{" "}
          <span><kbd>M</kbd> Manage</span>{" "}
          <i aria-hidden="true">·</i>{" "}
          <span><kbd>D</kbd> Display</span>
        </p>
      ) : null}
      <p>
        {version && !hosted ? "Collector" : "Dashboard"}{" "}
        {version || DASHBOARD_VERSION} ·
        auto-refresh every 60s
      </p>
    </footer>
  );
});
