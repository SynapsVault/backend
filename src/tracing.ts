/**
 * OpenTelemetry distributed tracing (#307).
 *
 * Must be the FIRST thing the process loads — auto-instrumentation patches
 * `node:http`, `undici` (the global `fetch`, used by the Stellar SDK and
 * the x402 facilitator client), and Express, and that only works if it
 * runs before those modules are first imported.
 *
 * Production / compiled build (package.json "start"):
 *   node --import ./dist/tracing.js dist/index.js
 *   The `--import` flag guarantees strict load order before any application
 *   module is evaluated. `shutdownTracing` is called by `gracefulShutdown`
 *   in src/index.ts so the SDK flushes after HTTP draining completes.
 *
 * Development (package.json "dev"):
 *   tsx watch src/index.ts
 *   `src/index.ts` imports `./tracing.js` as its very first statement, which
 *   achieves the same effective ordering for a tsx-run dev entrypoint.
 *
 * No-op unless OTEL_EXPORTER_OTLP_ENDPOINT is set: nothing is started,
 * nothing is exported, zero overhead locally.
 */
import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { ExpressInstrumentation } from "@opentelemetry/instrumentation-express";
import { UndiciInstrumentation } from "@opentelemetry/instrumentation-undici";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";

const TRACING_SHUTDOWN_TIMEOUT_MS = 5_000;

const otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

let sdk: NodeSDK | null = null;

if (otlpEndpoint) {
  sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME ?? "synapsvault-server",
    }),
    traceExporter: new OTLPTraceExporter({ url: otlpEndpoint }),
    instrumentations: [
      new HttpInstrumentation(),
      new ExpressInstrumentation(),
      // Node's global `fetch` runs on undici, not node:http — required for
      // outbound Soroban RPC and x402 facilitator calls to carry trace context.
      new UndiciInstrumentation(),
    ],
  });

  sdk.start();
}

/**
 * Flush and shut down the OpenTelemetry SDK.
 *
 * Called by `gracefulShutdown` in src/index.ts *after* HTTP draining
 * completes so all in-flight spans are finished before the exporter flushes.
 * Bounded by TRACING_SHUTDOWN_TIMEOUT_MS so an unresponsive collector cannot
 * block process exit. Safe to call when tracing is disabled (no-op).
 */
export async function shutdownTracing(): Promise<void> {
  if (!sdk) return;
  const current = sdk;
  sdk = null;
  await Promise.race([
    current.shutdown().catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, TRACING_SHUTDOWN_TIMEOUT_MS).unref()),
  ]);
}
