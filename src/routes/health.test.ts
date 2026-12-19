/**
 * Health route tests (#396, #397).
 *
 * #396 — both endpoints must report a consistent, env-driven version string.
 * #397 — readiness must return 503 / shutting_down during graceful shutdown and
 *         skip dependency probes; liveness must remain available throughout.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";

// ── shared hoisted mocks ────────────────────────────────────────────────────

const mockIsAccepting = vi.hoisted(() => vi.fn(() => true));
const mockGetCachedProbes = vi.hoisted(() =>
  vi.fn(async () => ({
    database: { status: "ok", latencyMs: 1 },
    sorobanRpc: { status: "ok", latencyMs: 2 },
  })),
);
const mockConfig = vi.hoisted(() => ({
  NETWORK: "testnet",
  ADMIN_API_KEY: "test-admin-key",
  ENABLE_DEBUG_ROUTES: false,
}));

vi.mock("../lib/lifecycle.js", () => ({ isAccepting: mockIsAccepting }));
vi.mock("../lib/probes.js", () => ({ getCachedProbes: mockGetCachedProbes }));
vi.mock("../lib/readiness.js", () => ({
  overallReadinessStatus: (checks: Record<string, { status: string }>) =>
    Object.values(checks).every((c) => c.status === "ok") ? "ok" : "degraded",
}));
vi.mock("../config.js", () => ({ config: mockConfig }));
vi.mock("../db/client.js", () => ({
  pgClient: Object.assign(vi.fn(), { reserve: vi.fn(), end: vi.fn() }),
}));
vi.mock("../lib/errors.js", () => ({
  AppError: class AppError extends Error {
    constructor(public code: string, message: string) {
      super(message);
    }
  },
}));
vi.mock("../lib/workerStatus.js", () => ({ getWorkerStatus: vi.fn(() => ({ isLeader: false })) }));

// ── helpers ─────────────────────────────────────────────────────────────────

async function buildApp() {
  // Re-import after mocks are in place so the module reads process.env fresh.
  const { default: router } = await import("./health.js");
  const app = express();
  app.use(router);
  // Minimal error handler so AppError 404s don't surface as unhandled.
  app.use(
    (err: { status?: number; statusCode?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(err.status ?? err.statusCode ?? 500).json({ error: err.message });
    },
  );
  return app;
}

// ── #396 version consistency ─────────────────────────────────────────────────

describe("#396 APP_VERSION in health responses", () => {
  describe("when APP_VERSION is set", () => {
    beforeEach(() => {
      process.env.APP_VERSION = "2.3.4-rc.1";
      vi.resetModules();
    });
    afterEach(() => {
      delete process.env.APP_VERSION;
      vi.resetModules();
    });

    it("liveness reports the env version", async () => {
      const app = await buildApp();
      const res = await request(app).get("/health");
      expect(res.status).toBe(200);
      expect(res.body.version).toBe("2.3.4-rc.1");
    });

    it("readiness reports the same env version", async () => {
      const app = await buildApp();
      const res = await request(app).get("/health/ready");
      expect(res.status).toBe(200);
      expect(res.body.version).toBe("2.3.4-rc.1");
    });

    it("liveness and readiness versions agree", async () => {
      const app = await buildApp();
      const [live, ready] = await Promise.all([
        request(app).get("/health"),
        request(app).get("/health/ready"),
      ]);
      expect(live.body.version).toBe(ready.body.version);
    });
  });

  describe("when APP_VERSION is absent", () => {
    beforeEach(() => {
      delete process.env.APP_VERSION;
      vi.resetModules();
    });
    afterEach(() => {
      vi.resetModules();
    });

    it("liveness falls back to 1.0.0", async () => {
      const app = await buildApp();
      const res = await request(app).get("/health");
      expect(res.status).toBe(200);
      expect(res.body.version).toBe("1.0.0");
    });

    it("readiness falls back to 1.0.0", async () => {
      const app = await buildApp();
      const res = await request(app).get("/health/ready");
      expect(res.status).toBe(200);
      expect(res.body.version).toBe("1.0.0");
    });
  });
});

// ── #397 shutdown / readiness transition ────────────────────────────────────

describe("#397 readiness during graceful shutdown", () => {
  beforeEach(() => {
    delete process.env.APP_VERSION;
    vi.resetModules();
  });
  afterEach(() => {
    vi.resetModules();
  });

  it("returns 503 shutting_down when isAccepting() is false", async () => {
    mockIsAccepting.mockReturnValue(false);
    const app = await buildApp();
    const res = await request(app).get("/health/ready");
    expect(res.status).toBe(503);
    expect(res.body.status).toBe("shutting_down");
  });

  it("shutdown response includes version so clients can correlate the draining replica", async () => {
    process.env.APP_VERSION = "3.0.0";
    mockIsAccepting.mockReturnValue(false);
    vi.resetModules();
    const app = await buildApp();
    const res = await request(app).get("/health/ready");
    expect(res.status).toBe(503);
    expect(res.body.version).toBe("3.0.0");
    delete process.env.APP_VERSION;
  });

  it("skips dependency probes when shutting down", async () => {
    mockIsAccepting.mockReturnValue(false);
    const app = await buildApp();
    await request(app).get("/health/ready");
    expect(mockGetCachedProbes).not.toHaveBeenCalled();
  });

  it("liveness remains 200 ok while draining", async () => {
    mockIsAccepting.mockReturnValue(false);
    const app = await buildApp();
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  it("returns 200 and runs probes when isAccepting() is true", async () => {
    mockIsAccepting.mockReturnValue(true);
    const app = await buildApp();
    const res = await request(app).get("/health/ready");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(mockGetCachedProbes).toHaveBeenCalled();
  });
});
