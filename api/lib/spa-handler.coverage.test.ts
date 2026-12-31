/**
 * COVERAGE SUITE — api/lib/spa-handler.ts (Task 4-f, wave F).
 *
 * Drives createSpaHandler through a real (tiny) Hono app whose only other
 * handler is a "STATIC-FALLTHROUGH" responder, so every next() lane is
 * observable. All external boundaries are mocked — no filesystem, no db:
 *   • node:fs/promises (stat/readFile) → the HTML template + its mtime cache,
 *   • ./seo-meta.js → deterministic per-route SEO (+ failure injection),
 *   • ./env.js → public-env keys (incl. script-breaking payloads),
 *   • ../queries/connection.js → the published-course count (cached, failing).
 * Pins: api/ + asset fall-through, cache headers on every lane, nonce +
 * script-safe __ENV__ injection, course-count/cache-bust substitution,
 * per-route SEO + canonical Link header, unknown-route 404 + noindex, and
 * SEO-failure resilience.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

const TEMPLATE =
  '<!doctype html><html><head><title>Raw Shell</title>__SEO_TITLE__</head><body>' +
  '<script>console.log("inline")</script>' +
  '<script src="/assets/app.js"></script>' +
  '<span>"%%OFFER_COUNT%%"</span><i>%%CACHE_BUST%%</i></body></html>';

const fsHolder = vi.hoisted(() => {
  const state = {
    template: "",
    mtime: 1000,
    frozen: false,
    statError: null as Error | null,
  };
  const stat = vi.fn(async () => {
    if (state.statError) throw state.statError;
    if (!state.frozen) state.mtime += 1;
    return { mtimeMs: state.mtime };
  });
  const readFile = vi.fn(async () => state.template);
  return { state, stat, readFile };
});
vi.mock("node:fs/promises", () => ({ stat: fsHolder.stat, readFile: fsHolder.readFile }));

const seoHolder = vi.hoisted(() => {
  const state = {
    failResolve: false,
    // ✅ OWNER DIRECTIVE (2026-12-27): slugs the mock DB reports as NOT
    // published — drives the article 404 lane.
    missingArticleSlugs: new Set<string>(),
  };
  // ✅ OWNER BRAND BRIEF (step 3): the harness knows every indexable static
  // route so the raw-HTML H1 injection lane is observable per route. Dynamic
  // detail patterns (/courses/<slug>, /articles/<slug>) are known routes too
  // (mirrors seo-meta's DYNAMIC_ROUTE_PATTERNS); the article 404 lane is
  // decided by the articleSlugPublished probe below.
  const KNOWN_ROUTES = new Set([
    "/",
    "/about",
    "/courses",
    "/admin",
    "/articles",
    "/references",
    "/faq",
    "/verify",
    "/terms",
    "/privacy",
    "/refund",
    "/login",
  ]);
  const isKnownSpaRoute = vi.fn(
    (path: string) => KNOWN_ROUTES.has(path) || /^\/(courses|articles)\/[^/]+$/.test(path),
  );
  const isNoindexPath = vi.fn((path: string) => path === "/admin");
  const robotsDirectiveFor = vi.fn((path: string) => (path === "/admin" ? "noindex, nofollow" : "noindex, follow"));
  const resolveRouteSeo = vi.fn(async (path: string) => {
    if (state.failResolve) throw new Error("seo down");
    return {
      title: `SEO ${path}`,
      description: `desc ${path}`,
      ogType: "website" as const,
      canonical: `https://seo.example${path}`,
      jsonLd: [],
    };
  });
  const applySeoToHtml = vi.fn(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- 3rd arg typed so mock.calls exposes the options tuple
    (html: string, seo: { title: string }, _opts?: { noindex: boolean; verifications: { google?: string; bing?: string } }) =>
      html.replace("__SEO_TITLE__", seo.title),
  );
  // ✅ OWNER DIRECTIVE (2026-12-27): live published-slug probe (fail-open
  // true on the real implementation; the mock answers from the fixture set).
  const articleSlugPublished = vi.fn(
    async (slug: string) => !state.missingArticleSlugs.has(slug),
  );
  // ✅ /ar/ ROUTES (phase 1): mirrors the real splitArPath (seo-meta.ts) so
  // the spa-handler's content-block routing works under the mock too.
  const splitArPath = vi.fn((path: string) => {
    if (path === "/ar") return { isAr: true, enPath: "/" };
    if (path.startsWith("/ar/")) return { isAr: true, enPath: path.slice(3) || "/" };
    return { isAr: false, enPath: path };
  });
  return {
    state,
    isKnownSpaRoute,
    isNoindexPath,
    robotsDirectiveFor,
    resolveRouteSeo,
    applySeoToHtml,
    articleSlugPublished,
    splitArPath,
  };
});
vi.mock("./seo-meta.js", () => ({
  isKnownSpaRoute: seoHolder.isKnownSpaRoute,
  isNoindexPath: seoHolder.isNoindexPath,
  robotsDirectiveFor: seoHolder.robotsDirectiveFor,
  resolveRouteSeo: seoHolder.resolveRouteSeo,
  applySeoToHtml: seoHolder.applySeoToHtml,
  articleSlugPublished: seoHolder.articleSlugPublished,
  splitArPath: seoHolder.splitArPath,
  // ✅ OWNER BRAND BRIEF (step 2 + step 5): the raw-HTML prerender lane. The
  // harness has no DB, so the mock mirrors the real builder's fallback
  // behavior (nav + footer wrapped around the plain static-H1 block) — and
  // the owner-directive article lane (non-published slug → «المقال غير
  // متاح» block, byte-matching the real builder).
  buildRouteStaticContentHtml: async (path: string) => {
    const m = await import("./seo-content.js");
    let inner = m.buildRouteStaticH1Html(path) ?? "";
    const articleMatch = /^\/articles\/([^/]+)$/.exec(path);
    if (articleMatch && !(await seoHolder.articleSlugPublished(decodeURIComponent(articleMatch[1])))) {
      inner =
        '<section dir="rtl" aria-label="المقال غير متاح">' +
        "<h1>المقال غير متاح</h1>" +
        "<p>ربما تم حذف المقال أو أنه غير منشور بعد — يمكنك العودة لقائمة المقالات.</p>" +
        "</section>";
    }
    return m.buildStaticNavHtml() + inner + m.buildStaticFooterHtml();
  },
}));

const envHolder = vi.hoisted(() => {
  const state = {
    publicKeys: {
      NODE_ENV: "test",
      FRONTEND_URL: "https://front.example.com",
      CLARITY_PROJECT_ID: "clr-1",
      GOOGLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com",
    } as Record<string, string>,
  };
  return { state, getPublicEnvKeys: () => state.publicKeys };
});
vi.mock("./env.js", () => ({
  env: { NODE_ENV: "test", FRONTEND_URL: "https://front.example.com" },
  getPublicEnvKeys: envHolder.getPublicEnvKeys,
}));

const courseHolder = vi.hoisted(() => {
  const state = { fail: false, count: 42 };
  const selectCalls = vi.fn();
  const builder = {
    from: () => builder,
    where: () => builder,
    then: (res: (v: unknown) => void, rej: (e: unknown) => void) => {
      if (state.fail) {
        rej(new Error("db down"));
        return;
      }
      Promise.resolve([{ count: state.count }]).then(res, rej);
    },
  };
  const db = {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    select: (_selection: unknown) => {
      selectCalls();
      return builder;
    },
  };
  return { state, selectCalls, db };
});
vi.mock("../queries/connection.js", () => ({ db: courseHolder.db, pool: {}, getDb: () => courseHolder.db }));

import { createSpaHandler } from "./spa-handler";

const DEFAULT_PUBLIC_KEYS = { ...envHolder.state.publicKeys };

function makeApp(opts: { nonce?: string; buildId?: string | null } = {}) {
  // Variables typing matches the cspNonce contract spa-handler reads via c.get("cspNonce")
  const app = new Hono<{ Variables: { cspNonce: string } }>();
  const buildId = opts.buildId === undefined ? "build-7" : opts.buildId;
  if (opts.nonce) {
    app.use("*", async (c, next) => {
      c.set("cspNonce", opts.nonce as string);
      await next();
    });
  }
  app.use("*", createSpaHandler(() => buildId));
  app.all("*", (c) => c.text("STATIC-FALLTHROUGH"));
  return app;
}

const HTML_ACCEPT = { accept: "text/html" };

beforeEach(() => {
  fsHolder.state.template = TEMPLATE;
  fsHolder.state.statError = null;
  fsHolder.state.frozen = false;
  fsHolder.stat.mockClear();
  fsHolder.readFile.mockClear();
  seoHolder.state.failResolve = false;
  seoHolder.state.missingArticleSlugs = new Set();
  for (const fn of [seoHolder.isKnownSpaRoute, seoHolder.isNoindexPath, seoHolder.robotsDirectiveFor, seoHolder.resolveRouteSeo, seoHolder.applySeoToHtml, seoHolder.articleSlugPublished]) {
    fn.mockClear();
  }
  courseHolder.state.fail = false;
  courseHolder.state.count = 42;
  courseHolder.selectCalls.mockClear();
  envHolder.state.publicKeys = { ...DEFAULT_PUBLIC_KEYS };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("spa-handler.coverage — fall-through lanes", () => {
  it("/api/* requests fall through before any cache header is set", async () => {
    const res = await makeApp({ nonce: "nonce-1" }).request("/api/messages", { headers: HTML_ACCEPT });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("STATIC-FALLTHROUGH");
    expect(res.headers.get("cache-control")).toBeNull();
    expect(res.headers.get("surrogate-control")).toBeNull();
  });

  it("static-asset paths fall through to serveStatic even with Accept: text/html", async () => {
    const app = makeApp({ nonce: "nonce-1" });
    for (const path of [
      "/assets/index-abc.js",
      "/styles/main.css",
      "/verify/google-123.html",
      "/page.htm",
      "/data/payload.json",
      "/robots.txt",
      "/sitemap.xml",
      "/deep/source.map",
      "/manifest.webmanifest",
      "/logo.png",
      "/photo.jpeg",
      "/icon.svg",
      "/pic.webp",
      "/pic.avif",
      "/pic.gif",
      "/favicon.ico",
      "/fonts/font.woff2",
      "/fonts/font.woff",
      "/fonts/font.ttf",
      "/fonts/font.eot",
    ]) {
      const res = await app.request(path, { headers: HTML_ACCEPT });
      expect(await res.text()).toBe("STATIC-FALLTHROUGH");
    }
    expect(fsHolder.stat).not.toHaveBeenCalled();
  });
});

describe("spa-handler.coverage — HTML shell lanes", () => {
  it("a missing index.html template → 404 JSON with aggressive anti-caching headers", async () => {
    fsHolder.state.statError = new Error("ENOENT: no such file or directory");
    const res = await makeApp({ nonce: "nonce-1" }).request("/", { headers: HTML_ACCEPT });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not Found" });
    expect(res.headers.get("cache-control")).toBe("no-store, no-cache, must-revalidate, proxy-revalidate");
    expect(res.headers.get("surrogate-control")).toBe("no-store");
    expect(res.headers.get("pragma")).toBe("no-cache");
    expect(res.headers.get("expires")).toBe("0");
    expect(fsHolder.readFile).not.toHaveBeenCalled();
  });

  it("known route + browser accept → 200 HTML with nonce, script-safe __ENV__, course count, cache-bust, SEO + canonical Link header", async () => {
    vi.stubEnv("BUILD_ID", "bust-9");
    const res = await makeApp({ nonce: "nonce-123" }).request("/", { headers: HTML_ACCEPT });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") ?? "").toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-cache, must-revalidate");
    expect(res.headers.get("surrogate-control")).toBe("no-store");
    expect(res.headers.get("link")).toBe('<https://seo.example/>; rel="canonical"');

    const body = await res.text();
    // CSP nonce injected into <head> and onto inline (src-less) scripts only
    expect(body).toContain('<head><meta name="csp-nonce" content="nonce-123">');
    expect(body).toContain('<script nonce="nonce-123">console.log("inline")</script>');
    expect(body).toContain('<script src="/assets/app.js"></script>');
    expect(body).not.toContain('<script nonce="nonce-123" src=');
    // __ENV__ script rides right after the nonce meta, carries buildId from the getter
    expect(body).toContain(
      '<meta name="csp-nonce" content="nonce-123"><script nonce="nonce-123">globalThis.__ENV__=' +
        '{"NODE_ENV":"test","FRONTEND_URL":"https://front.example.com","CLARITY_PROJECT_ID":"clr-1",' +
        '"GOOGLE_CLIENT_ID":"test-client-id.apps.googleusercontent.com","buildId":"build-7"};</script>',
    );
    // course count + cache-bust substitution
    expect(body).toContain('<span>"42"</span>');
    expect(body).toContain("<i>bust-9</i>");
    expect(body).not.toContain("%%OFFER_COUNT%%");
    expect(body).not.toContain("%%CACHE_BUST%%");
    // SEO rewrite applied through the mocked seo-meta
    expect(body).toContain("SEO /");
    const [, seoArg, optsArg] = seoHolder.applySeoToHtml.mock.calls[0];
    expect(seoArg).toMatchObject({ title: "SEO /", canonical: "https://seo.example/" });
    expect(optsArg).toEqual({ noindex: false, verifications: { google: undefined, bing: undefined } });
    expect(courseHolder.selectCalls).toHaveBeenCalledTimes(1); // first render queries the count
  });

  it("course count and template are cached: re-read only when mtime changes, db re-query only after expiry", async () => {
    vi.setSystemTime(Date.now() + 60 * 60_000); // outlive the 5-minute count TTL warmed by earlier tests
    const app = makeApp({ nonce: "nonce-123" });
    await app.request("/", { headers: HTML_ACCEPT });
    expect(courseHolder.selectCalls).toHaveBeenCalledTimes(1);

    // next request: count still cached (5-minute TTL), template re-read (mtime moved)
    const readsAfterFirst = fsHolder.readFile.mock.calls.length;
    await app.request("/courses", { headers: HTML_ACCEPT });
    expect(courseHolder.selectCalls).toHaveBeenCalledTimes(1);
    expect(fsHolder.readFile.mock.calls).toHaveLength(readsAfterFirst + 1);

    // freeze mtime → template cache hit, no new read
    fsHolder.state.frozen = true;
    await app.request("/courses", { headers: HTML_ACCEPT });
    expect(fsHolder.readFile.mock.calls).toHaveLength(readsAfterFirst + 1);

    // 6 minutes later the TTL lapses → exactly one re-query
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await app.request("/courses", { headers: HTML_ACCEPT });
    expect(courseHolder.selectCalls).toHaveBeenCalledTimes(2);
  });

  it("a failing course-count refresh keeps the previous value (fail-open cache)", async () => {
    vi.setSystemTime(Date.now() + 10 * 60 * 60_000); // force a fresh query — jumps past ANY TTL warmed by earlier tests
    const app = makeApp({ nonce: "nonce-123" });
    await app.request("/", { headers: HTML_ACCEPT });
    expect(courseHolder.selectCalls).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 10 * 60 * 60_000);
    courseHolder.state.fail = true;
    const res = await app.request("/courses", { headers: HTML_ACCEPT });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<span>"42"</span>'); // previous value survives
    expect(courseHolder.selectCalls).toHaveBeenCalledTimes(2); // the failing refresh was attempted
  });

  it("paths are normalized (trailing slash + query stripped) before route matching", async () => {
    const res = await makeApp({ nonce: "nonce-123" }).request("/courses/?utm=1", { headers: HTML_ACCEPT });
    expect(res.status).toBe(200);
    expect(seoHolder.resolveRouteSeo).toHaveBeenCalledWith("/courses");
    expect(res.headers.get("link")).toBe('<https://seo.example/courses>; rel="canonical"');
    expect(await res.text()).toContain("SEO /courses");
  });

  it("a null build id falls back to process.env.BUILD_ID, then to 'dev'", async () => {
    const res = await makeApp({ buildId: null, nonce: "nonce-123" }).request("/", { headers: HTML_ACCEPT });
    const body = await res.text();
    expect(body).toContain('"buildId":"dev"');
    expect(body).toContain("<i>dev</i>");
  });

  it("the injected __ENV__ payload is script-safe: <, >, U+2028 and U+2029 are escaped", async () => {
    envHolder.state.publicKeys = { NODE_ENV: 'test</script>\u2028x>\u2029' };
    const res = await makeApp({ nonce: "nonce-123" }).request("/", { headers: HTML_ACCEPT });
    const body = await res.text();
    expect(body).toContain('"NODE_ENV":"test\\u003c/script\\u003e\\u2028x\\u003e\\u2029"');
    expect(body).not.toContain('test</script>');
  });

  it("unknown SPA path → real HTTP 404 with the SPA HTML (soft-404 prevention) + noindex, no Link header", async () => {
    const res = await makeApp({ nonce: "nonce-123" }).request("/definitely-not-a-route", { headers: HTML_ACCEPT });
    expect(res.status).toBe(404);
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(res.headers.get("link")).toBeNull();
    const body = await res.text();
    expect(body).toContain("Raw Shell");
    expect(body).toContain('<meta name="csp-nonce" content="nonce-123">'); // nonce applied on the 404 lane too
    expect(body).toContain("globalThis.__ENV__=");
    expect(seoHolder.applySeoToHtml).not.toHaveBeenCalled();
  });

  // ── ✅ OWNER DIRECTIVE (2026-12-27): published articles are OPEN READING;
  // non-published article slugs answer a real 404 — isolated to the
  // article-detail lane, every other route untouched. ──
  it("published article slug → 200 open reading with per-route SEO + canonical Link header", async () => {
    fsHolder.state.template = TEMPLATE.replace("</body>", "<!--SEO_STATIC_CONTENT--></body>");
    const res = await makeApp({ nonce: "nonce-123" }).request("/articles/qa-open-reading-test", { headers: HTML_ACCEPT });
    expect(res.status).toBe(200);
    expect(seoHolder.articleSlugPublished).toHaveBeenCalledWith("qa-open-reading-test");
    expect(res.headers.get("x-robots-tag")).toBeNull();
    expect(res.headers.get("link")).toBe('<https://seo.example/articles/qa-open-reading-test>; rel="canonical"');
    const body = await res.text();
    expect(body).toContain("SEO /articles/qa-open-reading-test");
    expect(body).not.toContain("المقال غير متاح");
  });

  it("non-published article slug → real HTTP 404 + noindex + «المقال غير متاح» body, no SEO rewrite, no login bounce", async () => {
    fsHolder.state.template = TEMPLATE.replace("</body>", "<!--SEO_STATIC_CONTENT--></body>");
    seoHolder.state.missingArticleSlugs = new Set(["qa-draft-never-published"]);
    const res = await makeApp({ nonce: "nonce-123" }).request("/articles/qa-draft-never-published", { headers: HTML_ACCEPT });
    expect(res.status).toBe(404);
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(res.headers.get("link")).toBeNull();
    const body = await res.text();
    expect(body).toContain("المقال غير متاح");
    expect(body).toContain("ربما تم حذف المقال أو أنه غير منشور بعد");
    expect(body).not.toContain("<!--SEO_STATIC_CONTENT-->");
    expect(seoHolder.applySeoToHtml).not.toHaveBeenCalled();
    // "no login bounce" = the response STAYS on the article URL with a 404
    // status (asserted above) — the static nav's normal «تسجيل الدخول» item
    // is part of every prerender block and is not a redirect.
    expect(body).toContain('aria-label="المقال غير متاح"');
  });

  it("published course slug is untouched by the article 404 lane (no slug probe fired)", async () => {
    const res = await makeApp({ nonce: "nonce-123" }).request("/courses/etap-complete-course", { headers: HTML_ACCEPT });
    expect(res.status).toBe(200);
    expect(seoHolder.articleSlugPublished).not.toHaveBeenCalled();
    expect(res.headers.get("link")).toBe('<https://seo.example/courses/etap-complete-course>; rel="canonical"');
  });

  it("noindex route (/admin) → 200 + robots directive header + verification tokens passed to the SEO rewriter", async () => {
    vi.stubEnv("GOOGLE_SITE_VERIFICATION", "g-verify-token");
    const res = await makeApp({ nonce: "nonce-123" }).request("/admin", { headers: HTML_ACCEPT });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const [, , optsArg] = seoHolder.applySeoToHtml.mock.calls.at(-1) as [unknown, unknown, { noindex: boolean; verifications: { google?: string; bing?: string } }];
    expect(optsArg).toEqual({ noindex: true, verifications: { google: "g-verify-token", bing: undefined } });
  });

  it("without a CSP nonce the shell is served raw (no nonce meta, no env script), SEO still applies", async () => {
    const res = await makeApp({ nonce: undefined }).request("/", { headers: HTML_ACCEPT });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain("csp-nonce");
    expect(body).not.toContain("__ENV__");
    expect(body).toContain("SEO /");
  });

  it("SEO rewrite failure never breaks page delivery — logged, page still served, no Link header", async () => {
    seoHolder.state.failResolve = true;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await makeApp({ nonce: "nonce-123" }).request("/", { headers: HTML_ACCEPT });
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain("Raw Shell");
      expect(res.headers.get("link")).toBeNull();
      expect(errSpy).toHaveBeenCalledWith("[SPA] SEO rewrite failed", "seo down");
    } finally {
      errSpy.mockRestore();
    }
  });

  // ⚠️ LAST TWO: warm the module-level template cache (mtime change) and the
  // course-count cache — every cache-cold assertion above must run first.
  it("non-browser requests (Accept: */* — AI crawlers, probes) get the FULL SEO shell on deep routes too (GEO fix 2026-12-23)", async () => {
    const res = await makeApp({ nonce: "nonce-1" }).request("/courses", { headers: { accept: "application/json" } });
    expect(res.status).toBe(200);
    const body = await res.text();
    // Previously this fell through to a 404/holding page — AI crawlers with
    // Accept: */* could index nothing but the homepage. Now the SEO pipeline
    // serves every extension-less route regardless of Accept.
    expect(body).not.toBe("STATIC-FALLTHROUGH");
    expect(body).toContain("SEO /courses");
    expect(res.headers.get("cache-control")).toBe("no-cache, must-revalidate");
    expect(res.headers.get("surrogate-control")).toBe("no-store");
  });

  it("GEO static content (2026-12-23): the SEO_STATIC_CONTENT marker is injected on / and consumed on every other route", async () => {
    fsHolder.state.template = TEMPLATE.replace("</body>", "<!--SEO_STATIC_CONTENT--></body>");
    const app = makeApp();

    const home = await app.request("/", { headers: HTML_ACCEPT });
    const homeBody = await home.text();
    expect(homeBody).not.toContain("<!--SEO_STATIC_CONTENT-->");
    expect(homeBody).toContain('id="about-ahmed-etap"');
    expect(homeBody).toContain("من هو أحمد إيتاب");
    expect(homeBody).toContain("ما مدة الوصول للكورس بعد الشراء؟");
    expect(homeBody).toContain("https://www.youtube.com/@AhmedEtap");

    const courses = await app.request("/courses", { headers: HTML_ACCEPT });
    const coursesBody = await courses.text();
    expect(coursesBody).not.toContain("<!--SEO_STATIC_CONTENT-->");
    expect(coursesBody).not.toContain('id="about-ahmed-etap"');
    // ✅ OWNER BRAND BRIEF (step 3): non-home indexable routes get a static
    // H1 in the raw HTML (mirroring the Arabic H1 the React page renders).
    expect(coursesBody).toContain("<h1");
    expect(coursesBody).toContain("كل كورسات أحمد إيتاب — م. أحمد الباز في الهندسة الكهربية وETAP");
  });

  it("raw-HTML H1 (step 3): every indexable static route carries its mirrored Arabic H1; home/private/dynamic routes do not", async () => {
    fsHolder.state.template = TEMPLATE.replace("</body>", "<!--SEO_STATIC_CONTENT--></body>");
    const app = makeApp();

    const cases: Array<[string, string]> = [
      // ✅ OWNER BRAND BRIEF (step 3): owner-pinned literal H1s.
      ["/courses", "كل كورسات أحمد إيتاب — م. أحمد الباز في الهندسة الكهربية وETAP"],
      ["/articles", "مقالات أحمد إيتاب — م. أحمد الباز في القوى الكهربية و ETAP"],
      ["/references", "المراجع الهندسية"],
      ["/faq", "الأسئلة الشائعة عن كورسات أحمد إيتاب — م. أحمد الباز"],
      ["/verify", "التحقق من الشهادة"],
      ["/terms", "شروط وأحكام الاستخدام"],
      ["/privacy", "سياسة الخصوصية"],
      ["/refund", "سياسة الاسترداد"],
    ];
    for (const [path, h1] of cases) {
      const res = await app.request(path, { headers: HTML_ACCEPT });
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain(`<h1`);
      expect(body).toContain(h1);
      expect(body).not.toContain("<!--SEO_STATIC_CONTENT-->");
    }

    // Home uses the full GEO block (its own H1) — no route-H1 section.
    const home = await app.request("/", { headers: HTML_ACCEPT });
    const homeBody = await home.text();
    expect(homeBody).toContain("من هو أحمد إيتاب");
    // Private routes: no static H1 injection.
    const login = await app.request("/login", { headers: HTML_ACCEPT });
    const loginBody = await login.text();
    expect(loginBody).not.toContain("كل كورسات أحمد إيتاب — م. أحمد الباز في الهندسة الكهربية وETAP");

    // ✅ OWNER BRAND BRIEF (step 4): /about carries the full static entity
    // block (H1 + approved bio + official links) in the raw HTML.
    const about = await app.request("/about", { headers: HTML_ACCEPT });
    const aboutBody = await about.text();
    expect(aboutBody).toContain('id="about-page-static"');
    // ✅ OWNER BRAND BRIEF (step 3): the unified full-name H1.
    expect(aboutBody).toContain("أحمد إيتاب — م. أحمد الباز");
    expect(aboutBody).toContain("جامعة المنصورة");
    // ✅ OWNER BRAND BRIEF (step 7): the dead GitHub links removed — the
    // /about static block carries the 5 LIVE official channels only.
    expect(aboutBody).not.toContain("github.com");
  });
});
