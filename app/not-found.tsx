import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "Page not found" };

/** An address with no page behind it, such as /Display with a capital D. */
export default function NotFound() {
  return (
    <main className="dashboard" id="main-content" tabIndex={-1}>
      <div className="dashboard__shell">
        <div className="provider-empty-state">
          <span aria-hidden="true">◌</span>
          <h1>There is no page at this address</h1>
          <p>The dashboard has two pages: the overview and the always-on display.</p>
          <nav aria-label="Pages">
            <Link href="/">Dashboard</Link>
            <Link href="/display">Display</Link>
          </nav>
        </div>
      </div>
    </main>
  );
}
