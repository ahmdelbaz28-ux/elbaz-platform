/**
 * COVERAGE SUITE — api/lib/sentry.ts (Task 4-f, wave F).
 *
 * @sentry/node is fully mocked and ./env.js is a mutable stub, so the module's
 * guard matrix executes without any DSN or network:
 *   • no DSN or NODE_ENV=development → init/capture/withScope stay dormant,
 *     flushSentry short-circuits to true,
 *   • production init pins dsn/environment/tracesSampleRate/sendDefaultPii/
 *     ignoreErrors and the beforeSend scrubber deletes authorization/cookie/
 *     x-api-key headers and user ip/email while returning the same event,
 *   • captureException forwards tags/extra/user/level (bare call → empty hint),
 *   • captureMessage default/explicit level,
 *   • captureSecurityEvent severity matrix (critical→fatal, high→error,
 *     medium/low→warning) with tag/extra/user scope calls,
 *   • flushSentry forwards Sentry.flush(2000) once initialized,
 *   • initSentry is idempotent (initialized latch).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const sentryMock = vi.hoisted(() => ({
  init: vi.fn(),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  withScope: vi.fn(),
  flush: vi.fn(async () => true),
}));
vi.mock("@sentry/node", () => sentryMock);

const envMock = vi.hoisted(() => ({
  SENTRY_DSN: undefined as string | undefined,
  NODE_ENV: "test" as string,
}));
vi.mock("./env.js", () => ({ env: envMock }));

import { captureException, captureMessage, captureSecurityEvent, flushSentry, initSentry } from "./sentry";

interface FakeScope {
  setTag: ReturnType<typeof vi.fn>;
  setLevel: ReturnType<typeof vi.fn>;
  setExtra: ReturnType<typeof vi.fn>;
  setUser: ReturnType<typeof vi.fn>;
}

let scope: FakeScope;

beforeEach(() => {
  scope = { setTag: vi.fn(), setLevel: vi.fn(), setExtra: vi.fn(), setUser: vi.fn() };
  sentryMock.withScope.mockImplementation((cb: (s: FakeScope) => void) => {
    cb(scope);
  });
  for (const fn of [
    sentryMock.init,
    sentryMock.captureException,
    sentryMock.captureMessage,
    sentryMock.flush,
    scope.setTag,
    scope.setLevel,
    scope.setExtra,
    scope.setUser,
  ]) {
    fn.mockClear();
  }
});

describe("sentry.coverage — dormant lanes (no DSN / development)", () => {
  it("without SENTRY_DSN every capture lane is a no-op and flushSentry resolves true", async () => {
    envMock.SENTRY_DSN = undefined;
    envMock.NODE_ENV = "production"; // DSN absence alone must gate, not the env name
    initSentry();
    captureException(new Error("x"));
    captureMessage("m");
    captureSecurityEvent({ type: "probe", details: {}, severity: "low" });
    await expect(flushSentry()).resolves.toBe(true); // never initialized → no flush call
    expect(sentryMock.init).not.toHaveBeenCalled();
    expect(sentryMock.captureException).not.toHaveBeenCalled();
    expect(sentryMock.captureMessage).not.toHaveBeenCalled();
    expect(sentryMock.withScope).not.toHaveBeenCalled();
  });

  it("with a DSN but NODE_ENV=development the module stays dormant", async () => {
    envMock.SENTRY_DSN = "https://dummy@o1.ingest.sentry.io/1";
    envMock.NODE_ENV = "development";
    initSentry();
    captureException(new Error("x"));
    captureMessage("m");
    captureSecurityEvent({ type: "probe", details: {}, severity: "medium" });
    await expect(flushSentry()).resolves.toBe(true);
    expect(sentryMock.init).not.toHaveBeenCalled();
    expect(sentryMock.captureException).not.toHaveBeenCalled();
    expect(sentryMock.captureMessage).not.toHaveBeenCalled();
    expect(sentryMock.withScope).not.toHaveBeenCalled();
  });
});

describe("sentry.coverage — initialized production lane", () => {
  it("initSentry pins the production config and the beforeSend scrubber strips credentials + PII", () => {
    envMock.SENTRY_DSN = "https://dummy-public-key@o123.ingest.sentry.io/456";
    envMock.NODE_ENV = "production";
    initSentry();

    expect(sentryMock.init).toHaveBeenCalledTimes(1);
    const cfg = sentryMock.init.mock.calls[0][0] as {
      dsn: string;
      environment: string;
      tracesSampleRate: number;
      profilesSampleRate: number;
      sendDefaultPii: boolean;
      ignoreErrors: string[];
      beforeSend: (event: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(cfg.dsn).toBe("https://dummy-public-key@o123.ingest.sentry.io/456");
    expect(cfg.environment).toBe("production");
    expect(cfg.tracesSampleRate).toBe(0.1); // production sampling
    expect(cfg.profilesSampleRate).toBe(0.1);
    expect(cfg.sendDefaultPii).toBe(false);
    expect(cfg.ignoreErrors).toEqual(expect.arrayContaining(["ZodError", "RateLimitError"]));

    const event = {
      request: { headers: { authorization: "Bearer x", cookie: "sid=1", "x-api-key": "k", "user-agent": "ua" } },
      user: { id: "u1", ip_address: "10.0.0.1", email: "u@example.com", username: "u" },
    };
    const out = cfg.beforeSend(event) as typeof event;
    expect(out).toBe(event); // same object returned (never dropped)
    expect(out.request.headers).toEqual({ "user-agent": "ua" }); // sensitive headers deleted
    expect(out.user).toEqual({ id: "u1", username: "u" }); // ip/email deleted
  });

  it("captureException forwards tags/extra/user/level; a bare call passes an empty hint", () => {
    envMock.SENTRY_DSN = "https://dummy@o1.ingest.sentry.io/1";
    envMock.NODE_ENV = "production";
    captureException(new Error("boom"), {
      tags: { t: "1" },
      extra: { a: 1 },
      user: { id: "7", email: "e@x.example", role: "admin" },
      level: "warning",
    });
    expect(sentryMock.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: "warning",
      tags: { t: "1" },
      extra: { a: 1 },
      user: { id: "7", email: "e@x.example", role: "admin" },
    });

    captureException("plain-string");
    expect(sentryMock.captureException).toHaveBeenLastCalledWith("plain-string", {});
  });

  it("captureMessage defaults to info and honors explicit levels", () => {
    envMock.SENTRY_DSN = "https://dummy@o1.ingest.sentry.io/1";
    envMock.NODE_ENV = "production";
    captureMessage("default level");
    expect(sentryMock.captureMessage).toHaveBeenLastCalledWith("default level", "info");
    captureMessage("loud", "warning");
    expect(sentryMock.captureMessage).toHaveBeenLastCalledWith("loud", "warning");
  });

  it("captureSecurityEvent: critical → fatal scope level + fatal message; ip/userId are optional extras", () => {
    envMock.SENTRY_DSN = "https://dummy@o1.ingest.sentry.io/1";
    envMock.NODE_ENV = "production";
    captureSecurityEvent({
      type: "login_burst",
      details: { attempts: 12 },
      severity: "critical",
      ip: "203.0.113.9",
      userId: 9,
    });
    expect(scope.setTag).toHaveBeenCalledWith("security_event", "login_burst");
    expect(scope.setTag).toHaveBeenCalledWith("severity", "critical");
    expect(scope.setLevel).toHaveBeenCalledWith("fatal");
    expect(scope.setExtra).toHaveBeenCalledWith("security_details", { attempts: 12 });
    expect(scope.setExtra).toHaveBeenCalledWith("source_ip", "203.0.113.9");
    expect(scope.setUser).toHaveBeenCalledWith({ id: "9" });
    expect(sentryMock.captureMessage).toHaveBeenCalledWith("Security Event: login_burst", "fatal");
  });

  it("captureSecurityEvent: high → error level; medium/low → warning level (message always error unless critical)", () => {
    envMock.SENTRY_DSN = "https://dummy@o1.ingest.sentry.io/1";
    envMock.NODE_ENV = "production";

    captureSecurityEvent({ type: "csrf_miss", details: {}, severity: "high" });
    expect(scope.setLevel).toHaveBeenLastCalledWith("error");
    expect(sentryMock.captureMessage).toHaveBeenLastCalledWith("Security Event: csrf_miss", "error");

    captureSecurityEvent({ type: "rate_limit", details: {}, severity: "medium" });
    expect(scope.setLevel).toHaveBeenLastCalledWith("warning");
    expect(sentryMock.captureMessage).toHaveBeenLastCalledWith("Security Event: rate_limit", "error");

    captureSecurityEvent({ type: "suspicious_header", details: {}, severity: "low" });
    expect(scope.setLevel).toHaveBeenLastCalledWith("warning");
    expect(sentryMock.captureMessage).toHaveBeenLastCalledWith("Security Event: suspicious_header", "error");

    // no ip/userId → the optional scope extras/setUser never fire
    expect(scope.setExtra).not.toHaveBeenCalledWith("source_ip", expect.anything());
    expect(scope.setUser).not.toHaveBeenCalled();
  });

  it("flushSentry forwards Sentry.flush(2000) once the module is initialized", async () => {
    envMock.SENTRY_DSN = "https://dummy@o1.ingest.sentry.io/1";
    envMock.NODE_ENV = "production";
    initSentry(); // initialized here (first init of the file)
    await expect(flushSentry()).resolves.toBe(true);
    expect(sentryMock.flush).toHaveBeenCalledWith(2000);
    expect(sentryMock.flush).toHaveBeenCalledTimes(1);
  });

  it("initSentry is idempotent — later calls (even with degraded env) never re-init", () => {
    const initsBefore = sentryMock.init.mock.calls.length; // latch may already be set by earlier tests
    envMock.SENTRY_DSN = "https://dummy@o1.ingest.sentry.io/1";
    envMock.NODE_ENV = "production";
    initSentry();
    // degrade the env afterwards: the initialized latch must keep it dormant
    envMock.SENTRY_DSN = "";
    envMock.NODE_ENV = "development";
    initSentry();
    initSentry();
    expect(sentryMock.init).toHaveBeenCalledTimes(initsBefore); // zero new inits
  });
});
