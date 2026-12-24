import {
  expiredViewerCookie,
  isViewCodeConfigured,
  isViewerAuthorized,
  validateViewCode,
  viewerCookie,
} from "../../../lib/remote-auth";

/** Tells the page whether this browser already holds a valid session. */
export async function GET(request: Request) {
  return Response.json(
    { authenticated: await isViewerAuthorized(request) },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

function refusal(error: string, status: number) {
  return Response.json(
    { error },
    { status, headers: { "Cache-Control": "private, no-store" } },
  );
}

/** Trades the view code for a session cookie. */
export async function POST(request: Request) {
  // Both would end in a sign-in that cannot work, however right the code is.
  // Say so instead of "incorrect code".
  if (!isViewCodeConfigured()) return refusal("view_code_not_configured", 503);
  const { protocol, hostname } = new URL(request.url);
  // Browsers keep a Secure cookie only over HTTPS, or on this computer.
  if (
    protocol === "http:" &&
    hostname !== "localhost" &&
    !hostname.endsWith(".localhost") &&
    hostname !== "127.0.0.1"
  ) {
    return refusal("https_required", 400);
  }
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return refusal("invalid_json", 400);
  }
  // A body of null, or a code that is not text, is a wrong code, not a crash.
  const submitted = (payload as { code?: unknown } | null)?.code;
  const code = typeof submitted === "string" ? submitted.trim() : "";
  if (!(await validateViewCode(code))) return refusal("invalid_view_code", 401);
  return Response.json(
    { authenticated: true },
    {
      headers: {
        "Cache-Control": "private, no-store",
        "Set-Cookie": await viewerCookie(),
      },
    },
  );
}

/**
 * Signs this browser out by clearing its cookie. A cookie copied elsewhere
 * stays valid until VIEW_TOKEN is changed; see lib/remote-auth.ts.
 */
export async function DELETE() {
  return Response.json(
    { authenticated: false },
    {
      headers: {
        "Cache-Control": "private, no-store",
        "Set-Cookie": expiredViewerCookie(),
      },
    },
  );
}
