// Sent with the dashboard page wherever it is served: by the Worker when it is
// hosted and by `ai-usage-hub` on this computer. The page is never meant to be
// framed, and nothing on it needs a device permission.
export const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
};
