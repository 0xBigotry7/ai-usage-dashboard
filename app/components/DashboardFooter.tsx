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
}: {
  version: string | undefined;
  hosted: boolean;
}) {
  return (
    <footer className="dashboard-footer">
      <p>
        <span />
        Usage layers are never summed · missing observations labeled as such
      </p>
      <p>
        {version && !hosted ? "Collector" : "Dashboard"}{" "}
        {version || DASHBOARD_VERSION} ·
        auto-refresh every 60s
      </p>
    </footer>
  );
});
