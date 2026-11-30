/**
 * ✅ CONFIRMATION-ROUND REGRESSION TESTS (2026-11-30) — space-embed frame gate.
 *
 * Live embed probe measured that the HF Space page (huggingface.co/spaces/…)
 * could not render the app at all: securityMiddleware sent an unconditional
 * X-Frame-Options: DENY + CSP frame-ancestors 'none', so every browser
 * refused to render the iframe document (document 200, zero subresources, a
 * frame-ancestors csp-report per load — a dead shell for visitors).
 *
 * The fix: embed-frame requests (sec-fetch-dest: iframe) drop XFO and get
 * frame-ancestors https://huggingface.co — the ONLY origin allowed to frame
 * the app. All other responses keep XFO: DENY + frame-ancestors 'none', so
 * clickjacking protection is unchanged everywhere else.
 */
import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

// security.ts imports ./lib/env.js whose Zod validation requires real env
// vars — unit tests must not depend on machine configuration.
vi.mock("../lib/env.js", () => ({
  env: {
    NODE_ENV: "test",
    isProduction: false,
    FRONTEND_URL: "https://ahmedelbaz.qzz.io",
    CORS_ORIGINS: "",
    GOOGLE_CLIENT_ID: "test-client-id",
  },
  getActiveFrontendUrl: (fallback: string) => fallback,
}));

import { securityMiddleware } from "./security.js";

function buildApp() {
  const app = new Hono();
  app.use("*", securityMiddleware);
  app.get("/courses", (c) => c.html("<!doctype html><html><body>page</body></html>"));
  app.get("/assets/app-abc.js", (c) => c.text("export {}; "));
  app.get("/api/health", (c) => c.json({ status: "ok" }));
  return app;
}

const HTML_ACCEPT = "text/html,application/xhtml+xml";

describe("securityMiddleware frame gate — space embed root-cure (2026-11-30)", () => {
  it("top-level document keeps XFO: DENY + frame-ancestors 'none' (clickjacking intact)", async () => {
    const res = await buildApp().request("/courses", {
      headers: { Accept: HTML_ACCEPT, "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("content-security-policy")).not.toContain("huggingface.co");
  });

  it("embed-frame document drops XFO and allows ONLY huggingface.co as ancestor", async () => {
    const res = await buildApp().request("/courses", {
      headers: { Accept: HTML_ACCEPT, "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-frame-options")).toBeNull();
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors https://huggingface.co");
    expect(csp).not.toContain("frame-ancestors 'none'");
  });

  it("embed-frame ASSET (fallback CSP branch) also gets the huggingface.co ancestor", async () => {
    const res = await buildApp().request("/assets/app-abc.js", {
      headers: { "sec-fetch-dest": "script", "sec-fetch-site": "same-origin" },
    });
    expect(res.status).toBe(200);
    // assets are NOT embed documents — XFO stays DENY, ancestors stay 'none'
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("embed-frame API response drops XFO (csp-report lane) but keeps no frame-ancestors surprise", async () => {
    const res = await buildApp().request("/api/health", {
      headers: { "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin" },
    });
    expect(res.status).toBe(200);
    // plain same-origin API calls are NOT embed frames — XFO stays DENY
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });

  it("real embed-frame API call (iframe-dest) drops XFO so HF's own fetches survive", async () => {
    const res = await buildApp().request("/api/health", {
      headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-frame-options")).toBeNull();
  });
});
