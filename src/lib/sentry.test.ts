import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/node", () => ({
  init: vi.fn(),
  captureException: vi.fn(),
}));

vi.mock("../config.js", () => ({
  config: {
    SENTRY_DSN: "https://public@o0.ingest.sentry.io/1",
    NODE_ENV: "test",
  },
}));

import * as Sentry from "@sentry/node";
import { initSentry, isSensitiveKey } from "./sentry.js";

describe("Sentry sensitive field scrubbing (#339)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("normalizes mixed-case sensitive entries when matching field names", () => {
    expect(isSensitiveKey("signedXdr")).toBe(true);
    expect(isSensitiveKey("signedxdr")).toBe(true);
    expect(isSensitiveKey("SIGNEDXDR")).toBe(true);
    expect(isSensitiveKey("SignedXdr")).toBe(true);
    expect(isSensitiveKey("x-signedXdr-payload")).toBe(true);
    expect(isSensitiveKey("AGENT_SECRET_KEY")).toBe(true);
    expect(isSensitiveKey("agent_secret_key")).toBe(true);
    expect(isSensitiveKey("resourceSlug")).toBe(false);
    expect(isSensitiveKey("content-type")).toBe(false);
  });

  it("scrubs signedXdr across casings in headers, body, extras, and breadcrumbs while preserving safe fields", () => {
    initSentry();
    expect(Sentry.init).toHaveBeenCalledTimes(1);
    const options = vi.mocked(Sentry.init).mock.calls[0]?.[0];
    expect(options?.beforeSend).toBeTypeOf("function");

    const syntheticEvent = {
      request: {
        headers: {
          "content-type": "application/json",
          "x-request-id": "req-safe-123",
          signedXdr: "synthetic-header-camel",
          signedxdr: "synthetic-header-lower",
          SIGNEDXDR: "synthetic-header-upper",
          "X-SignedXdr": "synthetic-header-prefixed",
        },
        data: {
          signedXdr: "synthetic-body-camel",
          signedxdr: "synthetic-body-lower",
          SIGNEDXDR: "synthetic-body-upper",
          SignedXdr: "synthetic-body-pascal",
          resourceId: "res_safe_42",
          amountAtomic: "1000000",
        },
      },
      extra: {
        signedXdr: "synthetic-extra-camel",
        signedxdr: "synthetic-extra-lower",
        SIGNEDXDR: "synthetic-extra-upper",
        SignedXDR: "synthetic-extra-mixed",
        safeContextNote: "keep-me",
        retryAttempt: 2,
      },
      breadcrumbs: {
        values: [
          {
            message: "payment submission",
            data: {
              signedXdr: "synthetic-crumb-camel",
              SIGNEDXDR: "synthetic-crumb-upper",
              step: "verify",
            },
          },
        ],
      },
    };

    const scrubbed = options!.beforeSend!(syntheticEvent as never, {} as never) as unknown as typeof syntheticEvent;

    expect(scrubbed.request.headers).toEqual({
      "content-type": "application/json",
      "x-request-id": "req-safe-123",
      signedXdr: "[Filtered]",
      signedxdr: "[Filtered]",
      SIGNEDXDR: "[Filtered]",
      "X-SignedXdr": "[Filtered]",
    });

    expect(scrubbed.request.data).toEqual({
      signedXdr: "[Filtered]",
      signedxdr: "[Filtered]",
      SIGNEDXDR: "[Filtered]",
      SignedXdr: "[Filtered]",
      resourceId: "res_safe_42",
      amountAtomic: "1000000",
    });

    expect(scrubbed.extra).toEqual({
      signedXdr: "[Filtered]",
      signedxdr: "[Filtered]",
      SIGNEDXDR: "[Filtered]",
      SignedXDR: "[Filtered]",
      safeContextNote: "keep-me",
      retryAttempt: 2,
    });

    expect(scrubbed.breadcrumbs.values[0]?.data).toEqual({
      signedXdr: "[Filtered]",
      SIGNEDXDR: "[Filtered]",
      step: "verify",
    });
  });
});
