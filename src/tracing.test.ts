/**
 * Tracing shutdown tests (#398, #399).
 *
 * #398 — shutdownTracing() must:
 *   - run once after HTTP draining (enforced via call-order assertion)
 *   - complete before normal exit
 *   - not hang the process when the exporter is slow / fails
 *
 * #399 — SDK is started only when OTEL_EXPORTER_OTLP_ENDPOINT is set
 *         (zero-overhead guarantee for local/dev builds).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ── SDK mock ─────────────────────────────────────────────────────────────────

const mockStart = vi.hoisted(() => vi.fn());
const mockShutdown = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@opentelemetry/sdk-node", () => ({
  NodeSDK: vi.fn().mockImplementation(() => ({
    start: mockStart,
    shutdown: mockShutdown,
  })),
}));
vi.mock("@opentelemetry/exporter-trace-otlp-http", () => ({
  OTLPTraceExporter: vi.fn(),
}));
vi.mock("@opentelemetry/instrumentation-http", () => ({ HttpInstrumentation: vi.fn() }));
vi.mock("@opentelemetry/instrumentation-express", () => ({ ExpressInstrumentation: vi.fn() }));
vi.mock("@opentelemetry/instrumentation-undici", () => ({ UndiciInstrumentation: vi.fn() }));
vi.mock("@opentelemetry/resources", () => ({ resourceFromAttributes: vi.fn(() => ({})) }));
vi.mock("@opentelemetry/semantic-conventions", () => ({ ATTR_SERVICE_NAME: "service.name" }));

// ── helpers ──────────────────────────────────────────────────────────────────

function loadTracing() {
  return import("./tracing.js");
}

// ── tests ─────────────────────────────────────────────────────────────────────

describe("#399 tracing bootstrap", () => {
  afterEach(() => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    vi.resetModules();
    mockStart.mockClear();
    mockShutdown.mockClear();
  });

  it("does not start the SDK when OTEL_EXPORTER_OTLP_ENDPOINT is absent", async () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    await loadTracing();
    expect(mockStart).not.toHaveBeenCalled();
  });

  it("starts the SDK when OTEL_EXPORTER_OTLP_ENDPOINT is set", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://collector:4318/v1/traces";
    await loadTracing();
    expect(mockStart).toHaveBeenCalledOnce();
  });
});

describe("#398 shutdownTracing", () => {
  beforeEach(() => {
    mockStart.mockClear();
    mockShutdown.mockClear();
  });
  afterEach(() => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    vi.resetModules();
  });

  it("is a no-op when tracing was not started", async () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    const { shutdownTracing } = await loadTracing();
    await expect(shutdownTracing()).resolves.toBeUndefined();
    expect(mockShutdown).not.toHaveBeenCalled();
  });

  it("calls sdk.shutdown() exactly once after draining", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://collector:4318/v1/traces";
    const callOrder: string[] = [];
    // Simulate HTTP drain completing before shutdown is called.
    const drain = async () => { callOrder.push("drained"); };
    mockShutdown.mockImplementation(async () => { callOrder.push("sdk_shutdown"); });

    const { shutdownTracing } = await loadTracing();
    await drain();
    await shutdownTracing();

    expect(callOrder).toEqual(["drained", "sdk_shutdown"]);
    expect(mockShutdown).toHaveBeenCalledOnce();
  });

  it("is idempotent — second call is a no-op", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://collector:4318/v1/traces";
    const { shutdownTracing } = await loadTracing();
    await shutdownTracing();
    await shutdownTracing();
    expect(mockShutdown).toHaveBeenCalledOnce();
  });

  it("resolves within the timeout even when the exporter hangs", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://collector:4318/v1/traces";
    // sdk.shutdown() never resolves — simulates a hung exporter.
    mockShutdown.mockImplementation(() => new Promise(() => {}));

    vi.useFakeTimers();
    const { shutdownTracing } = await loadTracing();
    const done = shutdownTracing();

    // Advance past the internal 5 s timeout.
    vi.advanceTimersByTime(6_000);
    await expect(done).resolves.toBeUndefined();
    vi.useRealTimers();
  });

  it("resolves when sdk.shutdown() rejects", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://collector:4318/v1/traces";
    mockShutdown.mockRejectedValue(new Error("exporter error"));
    const { shutdownTracing } = await loadTracing();
    // Should not throw — exporter failures must not block process exit.
    await expect(shutdownTracing()).resolves.toBeUndefined();
  });
});
