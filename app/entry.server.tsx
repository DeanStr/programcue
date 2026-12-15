import { isbot } from "isbot";
import { renderToReadableStream } from "react-dom/server";
import type {
  EntryContext,
  HandleErrorFunction,
  RouterContextProvider,
} from "react-router";
import { ServerRouter } from "react-router";

import { StyleNonce } from "~/components/ui/scoped-style";
import {
  cspNonceContext,
  getCloudflareContext,
  requestCorrelationContext,
} from "~/platform/cloudflare-context";
import { sourceRevisionForLog } from "~/platform/observability/source-revision.server";

export const streamTimeout = 5_000;

// Framework errors can include the entire request URL, including search terms.
function logRouterError(
  request: Request,
  context: Readonly<RouterContextProvider>,
  event: "route-error" | "stream-error",
) {
  if (request.signal.aborted) return;
  const { env } = getCloudflareContext(context);
  console.error(
    JSON.stringify({
      level: "error",
      subsystem: "react-router",
      event,
      correlationId: context.get(requestCorrelationContext),
      sourceRevision: sourceRevisionForLog(env),
      method: request.method,
    }),
  );
}

export const handleError: HandleErrorFunction = (
  _error,
  { request, context },
) => {
  logRouterError(request, context, "route-error");
};

export default async function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  routerContext: EntryContext,
  loadContext: RouterContextProvider,
) {
  if (request.method.toUpperCase() === "HEAD") {
    return new Response(null, {
      status: responseStatusCode,
      headers: responseHeaders,
    });
  }

  let shellRendered = false;
  const userAgent = request.headers.get("user-agent");
  const cspNonce = loadContext.get(cspNonceContext);
  const body = await renderToReadableStream(
    <StyleNonce value={cspNonce.style}>
      <ServerRouter
        context={routerContext}
        nonce={cspNonce.script}
        url={request.url}
      />
    </StyleNonce>,
    {
      signal: AbortSignal.timeout(streamTimeout + 1_000),
      onError() {
        responseStatusCode = 500;
        if (shellRendered) logRouterError(request, loadContext, "stream-error");
      },
    },
  );
  shellRendered = true;

  if ((userAgent && isbot(userAgent)) || routerContext.isSpaMode) {
    await body.allReady;
  }

  responseHeaders.set("Content-Type", "text/html");
  return new Response(body, {
    headers: responseHeaders,
    status: responseStatusCode,
  });
}
