/** Cloudflare Worker entry point for AI Usage Dashboard. */
import handler from "vinext/server/app-router-entry";
import {
  DEFAULT_COLLECTOR_PORT,
  applyWorkerSecurityHeaders,
} from "../bin/security-headers.mjs";

type HandlerArguments = Parameters<typeof handler.fetch>;

function envCollectorPort(): number | string {
  if (typeof process !== "undefined" && process.env?.USAGE_HUB_PORT) {
    return process.env.USAGE_HUB_PORT;
  }
  return DEFAULT_COLLECTOR_PORT;
}

// Every response the Worker makes passes through here. Static files are
// served by the assets layer without it; public/_headers gives them the same.
function withSecurityHeaders(response: Response, requestUrl: string): Response {
  const secured = new Response(response.body, response);
  applyWorkerSecurityHeaders(secured.headers, {
    requestUrl,
    collectorPort: envCollectorPort(),
  });
  return secured;
}

const worker = {
  async fetch(
    request: Request,
    env: HandlerArguments[1],
    ctx: HandlerArguments[2],
  ): Promise<Response> {
    const response = await handler.fetch(request, env, ctx);
    return withSecurityHeaders(response, request.url);
  },
};

export default worker;
