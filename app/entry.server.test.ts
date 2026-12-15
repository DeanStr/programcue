import { RouterContextProvider } from "react-router";
import { expect, it, vi } from "vitest";
import { handleError } from "./entry.server";
import {
  cloudflareContext,
  requestCorrelationContext,
} from "./platform/cloudflare-context";
import { requestCorrelationId } from "./platform/observability/request-correlation";

it("keeps private search URLs and exception text out of router logs", async () => {
  const request = new Request(
    "https://example.test/admin/speakers?query=alex@example.test",
  );
  // With no inbound ID the Worker generates one. Both log events must use it.
  const correlationId = requestCorrelationId(request);
  const context = new RouterContextProvider();
  context.set(requestCorrelationContext, correlationId);
  context.set(cloudflareContext, {
    env: {
      SOURCE_REVISION: "test-revision",
    } as unknown as CloudflareEnvironment,
    ctx: {} as ExecutionContext,
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await handleError(new Error(`Failed to load ${request.url}`), {
      request,
      context,
      params: {},
    } as Parameters<typeof handleError>[1]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain("alex");
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      event: "route-error",
      method: "GET",
      correlationId,
      sourceRevision: "test-revision",
    });
  } finally {
    log.mockRestore();
  }
});
