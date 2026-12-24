import type { Metadata } from "next";
import { UsageDashboard } from "../usage-dashboard";

// Tells this tab from the main dashboard's.
export const metadata: Metadata = { title: "Display" };

export default function DisplayPage() {
  return <UsageDashboard displayMode />;
}
