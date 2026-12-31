import { join } from "node:path";

// What the desktop widget is compiled from: its own files, and those it shares
// with the app so that both say and compute the same.
export function widgetSources(root) {
  return [
    ...["UsageWidget.swift", "WidgetBoard.swift"].map((file) => join(root, "apps", "macos-widget", file)),
    ...["Localization.swift", "Translations.swift", "UsageTimestamp.swift", "GaugeModel.swift", "BrandAssets.swift",
      "LimitPace.swift", "WidgetFeed.swift"].map((file) => join(root, "apps", "macos-menu-bar", "Sources", "UsageMenuBar", file)),
  ];
}
