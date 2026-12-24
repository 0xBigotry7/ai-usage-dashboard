/** Cloudflare Worker entry point for AI Usage Dashboard. */
import handler from "vinext/server/app-router-entry";
import { SECURITY_HEADERS } from "../bin/security-headers.mjs";

type HandlerArguments = Parameters<typeof handler.fetch>;

// Every response the Worker makes passes through here. Static files are
// served by the assets layer without it; public/_headers gives them the same.
function withSecurityHeaders(response: Response): Response {
  const secured = new Response(response.body, response);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    secured.headers.set(name, value);
  }
  return secured;
}

const worker = {
  async fetch(
    request: Request,
    env: HandlerArguments[1],
    ctx: HandlerArguments[2],
  ): Promise<Response> {
    const response = await handler.fetch(request, env, ctx);
    return withSecurityHeaders(response);
  },
};

export default worker;
