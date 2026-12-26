import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "AI Usage Dashboard",
    template: "%s · AI Usage Dashboard",
  },
  description: "An extensible AI quota and token usage dashboard.",
  icons: {
    icon: [{ url: "/favicon.svg", type: "image/svg+xml" }],
  },
  openGraph: {
    title: "AI Usage Dashboard",
    description:
      "A local-first dashboard for AI quotas, tokens, and balances across providers.",
    type: "website",
    images: [
      {
        url: "/og.png",
        width: 1200,
        height: 630,
        alt: "AI Usage Dashboard",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "AI Usage Dashboard",
    description:
      "A local-first dashboard for AI quotas, tokens, and balances across providers.",
    images: ["/og.png"],
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#0b0d10",
  // The page is dark only: native checkboxes and scrollbars follow.
  colorScheme: "dark",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>
        <noscript>
          <p className="noscript-notice">
            This dashboard needs JavaScript to read and show usage. Turn it on
            for this page and reload.
          </p>
        </noscript>
        {children}
      </body>
    </html>
  );
}
