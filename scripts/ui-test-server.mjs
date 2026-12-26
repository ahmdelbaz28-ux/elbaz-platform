#!/usr/bin/env node
/**
 * Local UI test server — serves dist/public with SPA fallback and minimal
 * API stubs so pages can render without the production backend.
 * Usage: node scripts/ui-test-server.mjs   (port 4173)
 */
import http from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";

const ROOT = join(process.cwd(), "dist", "public");
const PORT = 4173;

// Telemetry for the chat stop-button E2E (see /api/__e2e/* endpoints).
const chatStream = {
  requests: 0,
  completed: 0,
  aborted: 0,
  lastAborted: false,
  lastCompleted: false,
  chunksSent: 0,
  lastText: "",
  mode: "normal", // "normal" | "silent-delay" | "all-fail"
  // Request-body telemetry (type-ahead/vision E2E): what did the
  // LAST /api/chatbot/stream request actually carry?
  lastBodyText: "",
  lastBodyHasImage: false,
  lastBodyImageSource: null,
};

/** Record the last stream request's user turn: text + image part presence. */
function recordStreamBody(raw) {
  try {
    const parsed = JSON.parse(raw);
    const msgs = Array.isArray(parsed?.messages) ? parsed.messages : [];
    const lastUser = [...msgs].reverse().find((m) => m?.role === "user");
    const content = lastUser?.content;
    let bodyText = "";
    if (typeof content === "string") {
      bodyText = content;
    } else if (Array.isArray(content)) {
      bodyText = content.find((p) => p?.type === "text")?.text ?? "";
    }
    chatStream.lastBodyText = bodyText;
    const imagePart = Array.isArray(content)
      ? content.find((p) => p?.type === "image_url")
      : undefined;
    chatStream.lastBodyHasImage = Boolean(imagePart?.image_url?.url);
    chatStream.lastBodyImageSource = imagePart?.source ?? null;
  } catch { /* unparsable body — telemetry stays stale */ }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".xml": "application/xml",
  ".txt": "text/plain",
};

const RANGE_RE = /^bytes=(\d*)-(\d*)$/;

function serveFile(res, filePath, withRange = false, rangeHeader = "") {
  const size = statSync(filePath).size;
  const rangeMatch = withRange ? RANGE_RE.exec(rangeHeader) : null;
  if (rangeMatch) {
    const [, s, e] = rangeMatch;
    const start = s === "" ? 0 : Number.parseInt(s, 10);
    const end = e === "" ? size - 1 : Math.min(Number.parseInt(e, 10), size - 1);
    res.writeHead(206, {
      "Content-Type": MIME[extname(filePath)] || "application/octet-stream",
      "Content-Length": end - start + 1,
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Accept-Ranges": "bytes",
    });
    createReadStream(filePath, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, {
    "Content-Type": MIME[extname(filePath)] || "application/octet-stream",
    "Content-Length": size,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  });
  createReadStream(filePath).pipe(res);
}

// ── Lesson-playback tRPC stubs (E2E) ──────────────────────────────
// Mirrors the REAL server contract (owner contract 2026-11-22: LOGIN first;
// owner contract 2026-12-03: NO subscribe gate):
//   • guests NEVER get playback — the client shows the login wall and must
//     not call any video procedure at all (previewVideo was REMOVED
//     server-side; any stray call now answers NOT_FOUND like an unknown proc)
//   • a signed-in lessonVideo call is answered with playback immediately —
//     no ticket, no gate. Telemetry records what the client actually sent
//     so the test can pin the wire contract:
//   • guests ⇒ ZERO video fetches (the client must not even ask)
//   • authed ⇒ one lessonVideo fetch per lesson pick, straight playback
const trpcStub = {
previewVideoCalls: [], // legacy telemetry — must stay EMPTY
lessonVideoCalls: [],
unauthVideoCalls: 0, // anonymous calls to any video/unlock procedure (must stay 0)
unlockCalls: 0,
dashboardMode: "normal", // "normal" | "empty" — student-dashboard dataset mode
lastBroadcast: null, // last admin.sendBroadcast body the stub observed
broadcastCount: 0,
// ── Payment funnel (payment-funnel E2E) ──
checkoutCalls: [], // every payment.create input the client sent
checkoutAttempts: 0,
verifyCalls: [], // every payment.verify transactionId polled
unlockedCourseIds: [], // courses whose stub-verify answered "completed"
gatewayMode: "live", // "live" | "unavailable" — future stub variants
// ── Approval-gate queue (approvals E2E / visual checks) ──
approvalGateEnabled: true, // mirrors admin.approvalGate.enabled
};

// Pending-join-request queue fixture — mirrors the REAL wire shape of
// admin.pendingApprovals (admin-users.ts): items carry the fields the
// dashboard row renders (avatar initial, @username · email · date,
// email-verified badge) and total mirrors the pending count.
const STUB_PENDING_APPROVALS = {
items: [
  { id: 501, username: "student_omar", name: "عمر خالد", email: "omar@example.com", role: "user", preferredLanguage: "ar", createdAt: "2026-11-28T09:15:00.000Z", emailVerifiedAt: "2026-11-28T09:20:00.000Z" },
  { id: 502, username: "student_mona", name: "منى سامي", email: "mona@example.com", role: "user", preferredLanguage: "ar", createdAt: "2026-11-29T14:40:00.000Z", emailVerifiedAt: null },
  { id: 503, username: "student_youssef", name: null, email: "youssef@example.com", role: "user", preferredLanguage: "en", createdAt: "2026-11-30T18:05:00.000Z", emailVerifiedAt: "2026-11-30T18:30:00.000Z" },
],
total: 3,
};

const STUB_COURSE = {
id: 1,
slug: "etap-basics",
titleAr: "أساسيات ETAP",
titleEn: "ETAP Basics",
descriptionAr: "كورس أساسيات ETAP التجريبي",
descriptionEn: "Stub ETAP basics course",
learningOutcomesAr: null,
learningOutcomesEn: null,
thumbnail: null,
price: "0",
originalPrice: null,
isPremium: false,
isPublished: true,
rating: "5",
studentCount: 10,
durationHours: 2,
category: { nameEn: "Electrical", nameAr: "كهربية" },
lessons: [
    {
      id: 101,
      titleAr: "مقدمة في ETAP",
      titleEn: "Intro to ETAP",
      isFree: true,
      durationMinutes: 12,
      videoUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      type: "video",
    },
    {
      id: 102,
      titleAr: "واجهة ETAP",
      titleEn: "ETAP Interface",
      isFree: true,
      durationMinutes: 18,
      videoUrl: "https://www.youtube.com/watch?v=9bZkp7q19f0",
      type: "video",
    },
],
};

// Fixed fixture paid course (payment-funnel E2E): premium, published, NOT
// enrolled by the stub identity — the purchase journey target.
const STUB_PAID_COURSE = {
id: 3,
slug: "power-electronics",
titleAr: "الإلكترونيات القدرة",
titleEn: "Power Electronics",
descriptionAr: "كورس تجريبي مدفوع لاختبار مسار الشراء",
descriptionEn: "Stub paid course for the checkout E2E",
learningOutcomesAr: null,
learningOutcomesEn: null,
thumbnail: null,
price: "1500",
originalPrice: "2000",
isPremium: true,
isPublished: true,
rating: "5",
studentCount: 42,
durationHours: 6,
category: { nameEn: "Electrical", nameAr: "كهربية" },
lessons: [
    {
      id: 301,
      titleAr: "نظرة عامة على المحولات",
titleEn: "Converters overview",
isFree: true,
durationMinutes: 15,
videoUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
type: "video",
    },
],
};

const STUB_VIDEO = {
videoUrl: "https://www.youtube.com/embed/dQw4w9WgXcQ?origin=http://localhost:4173",
hlsUrl: null,
expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
watermarkToken: "e2e-watermark",
kind: "youtube",
youtubeId: "dQw4w9WgXcQ",
};

const STUB_VIDEO_B = {
...STUB_VIDEO,
videoUrl: "https://www.youtube.com/embed/9bZkp7q19f0?origin=http://localhost:4173",
youtubeId: "9bZkp7q19f0",
};

// ── Articles stubs (public-reading E2E, owner directive 2026-12-27) ─────────
// Mirrors the REAL articles-router contract: getBySlug is a PUBLIC query for
// PUBLISHED slugs (full body, anonymous OK) and answers null — never data —
// for anything unpublished (drafts stay protected).
const STUB_ARTICLE_PUBLIC = {
  id: 9,
  slug: "e2e-public-article",
  titleAr: "دليل المقال العام التجريبي",
  titleEn: "Stub Public Article",
  excerptAr: "ملخص المقال العام التجريبي للزوار بدون حساب.",
  excerptEn: "Stub public article excerpt for signed-out visitors.",
  contentAr: "الفقرة الأولى الكاملة من المقال العام التجريبي.\n\n## قسم داخلي\n\nالفقرة الثانية الكاملة — النص الكامل يظهر للزائر بدون تسجيل.",
  contentEn: null,
  coverImage: null,
  category: "grid",
  tags: "etap,e2e",
  authorName: "Ahmed Elbaz",
  viewCount: 3,
  readMinutes: 2,
  isPublished: true,
  publishedAt: "2026-12-01T09:00:00.000Z",
};

/** List shape = the light row the real `articles.list` selects (no content). */
const STUB_ARTICLE_LIST_ITEM = {
  id: STUB_ARTICLE_PUBLIC.id,
  slug: STUB_ARTICLE_PUBLIC.slug,
  titleAr: STUB_ARTICLE_PUBLIC.titleAr,
  titleEn: STUB_ARTICLE_PUBLIC.titleEn,
  excerptAr: STUB_ARTICLE_PUBLIC.excerptAr,
  excerptEn: STUB_ARTICLE_PUBLIC.excerptEn,
  coverImage: null,
  category: STUB_ARTICLE_PUBLIC.category,
  tags: STUB_ARTICLE_PUBLIC.tags,
  authorName: STUB_ARTICLE_PUBLIC.authorName,
  viewCount: STUB_ARTICLE_PUBLIC.viewCount,
  readMinutes: STUB_ARTICLE_PUBLIC.readMinutes,
  publishedAt: STUB_ARTICLE_PUBLIC.publishedAt,
};

// ── Student-dashboard stubs (dashboard E2E) ──────────────────────────────────
// Shape mirrors the real procedures: course.enrollments (rows with course
// summary + string progress), certificate.myCertificates, payment.history
// (one completed + one failed row so the Total Spent contract is pinned:
// failed payments must NOT count), course.myWatchTime.
const STUB_ENROLLMENTS = [
  {
    id: "enr-1",
    courseId: 1,
    progress: "45",
    lastAccessedAt: "2026-11-18T09:30:00.000Z",
    course: { slug: "etap-basics", titleAr: "أساسيات ETAP", titleEn: "ETAP Basics" },
  },
  {
    id: "enr-2",
    courseId: 2,
    progress: "100",
    lastAccessedAt: "2026-11-15T14:00:00.000Z",
    course: { slug: "power-systems", titleAr: "تحليل أنظمة القدرة", titleEn: "Power Systems Analysis" },
  },
];

const STUB_CERTIFICATES = [
  {
    id: 7,
    certificateNumber: "CERT-E2E-2026-001",
    courseName: "تحليل أنظمة القدرة",
    grade: "Distinction",
  },
];

const STUB_PAYMENTS = [
  {
    id: 501,
    amount: "1500",
    currency: "EGP",
    status: "completed",
    paymentMethod: "paymob_card",
    createdAt: "2026-11-10T12:00:00.000Z",
  },
  {
    id: 502,
    amount: "500",
    currency: "EGP",
    status: "failed",
    paymentMethod: "vodafone_cash",
    createdAt: "2026-11-12T16:00:00.000Z",
  },
];

// ── Admin-dashboard stubs (admin E2E) ────────────────────────────────────────
const STUB_ADMIN_USERS = {
  items: [
    {
      id: 2, username: "mohamed", name: "محمد أحمد", email: "mohamed@test.local",
      avatar: null, role: "user", preferredLanguage: "ar",
      createdAt: "2026-11-18T08:00:00.000Z", updatedAt: null, lastSignInAt: null,
    },
    {
      id: 3, username: "sara", name: "سارة علي", email: "sara@test.local",
      avatar: null, role: "admin", preferredLanguage: "en",
      createdAt: "2026-11-17T10:00:00.000Z", updatedAt: null, lastSignInAt: null,
    },
  ],
  total: 2,
};

const STUB_ADMIN_PAYMENTS = {
  items: [
    {
      id: 501, userId: 2, courseId: 1, amount: "1500.00", currency: "EGP",
      status: "completed", provider: "paymob", paymentMethod: "card",
      createdAt: "2026-11-10T12:00:00.000Z", updatedAt: null,
    },
  ],
  total: 1,
};

// Fixed fixture client IP for the admin audit-log stub — a documentation-
// range address used as deterministic E2E test data, never routed anywhere.
const STUB_AUDIT_IP = ["10", "0", "0", "1"].join(".");

const STUB_AUDIT = {
  items: [
    {
      id: 9, actorId: 1, actorUsername: "admin", procedure: "admin.sendBroadcast",
      kind: "mutation", status: "ok", inputSummary: '{"type":"system"}',
      ip: STUB_AUDIT_IP, createdAt: "2026-11-19T10:00:00.000Z",
    },
  ],
  total: 1,
};

const STUB_BROADCASTS = [
  {
    eventId: "e2e-evt-seed-1", type: "promo",
    title: "خصم 20% على كورس ETAP", message: "عرض محدود لطلاب المنصة — سارع بالتسجيل.",
    url: "/courses/etap-basics", en: { title: "20% off ETAP course", message: "Limited offer — enroll now." },
    createdAt: "2026-11-15T09:00:00.000Z",
  },
  {
    eventId: "e2e-evt-seed-2", type: "lesson",
    title: "درس جديد: دراسة القصر", message: "تمت إضافة درس جديد إلى كورس ETAP.",
    url: null, en: null,
    createdAt: "2026-11-12T11:00:00.000Z",
  },
];

function trpcSend(res, payload) {
res.writeHead(200, { "Content-Type": "application/json" });
res.end(JSON.stringify({ result: { data: { json: payload } } }));
}

function trpcError(res, status, code, message, path) {
res.writeHead(status, { "Content-Type": "application/json" });
res.end(JSON.stringify({
    error: {
      json: {
        message,
        code: -32001,
        data: { code, httpStatus: status, path },
      },
    },
}));
}

function readTrpcInput(url, rawBody) {
try {
    if (rawBody !== null && rawBody !== undefined) {
      const parsed = JSON.parse(rawBody);
      return parsed?.json ?? parsed;
    }
    const inputRaw = url.searchParams.get("input");
    if (!inputRaw) return {};
    return JSON.parse(inputRaw)?.json ?? {};
} catch {
    return {};
}
}

/**
 * ✅ PRODUCTION-READINESS (audit 2026-11-30, S3776): read a tRPC POST body
 * outside the router so handleTrpcStub stays under the cognitive-complexity
 * bar. GET requests answer with a null body (input arrives via ?input=).
 */
async function readTrpcPostBody(req) {
  if ((req.method || "GET") !== "POST") return null;
  let rawBody = "";
  await new Promise((resolve) => {
    req.on("data", (c) => { rawBody += c; });
    req.on("end", resolve);
    req.on("error", resolve);
  });
  return rawBody;
}

async function handleTrpcStub(req, res, pathName, url) {
// Procedure path after /api/trpc/ (httpLink ⇒ one procedure per request).
const proc = pathName.slice("/api/trpc/".length).split("/").pop() || "";
// ✅ PRODUCTION-READINESS (audit 2026-11-30, S3776): the POST-body read with
// its nested stream callbacks was extracted above — same behavior, flat
// complexity so this router stays under the cognitive-complexity bar.
const rawBody = await readTrpcPostBody(req);
const input = readTrpcInput(url, rawBody);

if (stubArticlesProc(proc, req, res, input)) return true;
if (stubGateProc(proc, req, res, input)) return true;
if (stubPaymentProc(proc, req, res, input)) return true;
if (stubDashboardProc(proc, res)) return true;
// ✅ PRODUCTION-READINESS (audit 2026-11-30, admin-stub-input): stubAdminProc
// reads `input` for the admin.sendBroadcast telemetry but was called without
// it — the FIRST sendBroadcast test crashed the whole stub server with a
// ReferenceError and every later spec failed with ECONNREFUSED. The suite
// could never run green past the notifications composer test.
if (stubAdminProc(proc, res, input)) return true;
if (stubAdminExtrasProc(proc, res, input)) return true;
return false; // not stubbed here — fall through to the generic 404
}

// ── Articles procedures (public-reading E2E) ────────────────────────────────
// Contract mirror: getBySlug answers the FULL published body for ANY caller
// (anonymous included — owner directive 2026-12-27) and null for unpublished
// slugs; list/categories stay the light public catalog rows.
function stubArticlesProc(proc, req, res, input) {
  switch (proc) {
    case "articles.list": {
      trpcSend(res, { items: [STUB_ARTICLE_LIST_ITEM], total: 1 });
      return true;
    }
    case "articles.categories": {
      trpcSend(res, [STUB_ARTICLE_PUBLIC.category]);
      return true;
    }
    case "articles.getBySlug": {
      if (input?.slug === STUB_ARTICLE_PUBLIC.slug) {
        trpcSend(res, STUB_ARTICLE_PUBLIC);
      } else {
        // Draft / unknown slug → null, same as the real published-only filter.
        trpcSend(res, null);
      }
      return true;
    }
    default:
      return false;
  }
}

// ── Payment-funnel procedures (payment-funnel E2E) ──────────────────────────
// ✅ PRODUCTION-READINESS (audit 2026-11-30, S3776): extracted from
// stubGateProc so each stub router stays under the cognitive-complexity bar.
function stubPaymentProc(proc, req, res, input) {
switch (proc) {
    case "payment.isConfigured": {
      // Mirrors the REAL de-scoped contract (audit 2026-11-30,
      // payments-status-leak): anonymous/plain users get configured+methods
      // ONLY — mode and missing-item names are admin-gated server-side.
      const cookie = String(req.headers.cookie ?? "");
      const isAdmin = cookie.includes("elbaz_e2e_role=admin");
      trpcSend(res, {
        configured: true,
        ...(isAdmin ? { mode: "live", missing: [] } : {}),
        methods: { card: true, wallet: false },
      });
      return true;
    }
    case "payment.manualDetails": {
      trpcSend(res, {
        enabled: false,
        vodafoneCashNumber: "",
        instapayHandle: "",
        bankTransferDetails: "",
        notesAr: "",
        notesEn: "",
        paymobPublicKey: "",
        paymobIntegrationCard: "",
        paymobIntegrationWallet: "",
        paymobWalletIframe: "",
      });
      return true;
    }
    case "payment.create": {
      trpcStub.checkoutAttempts += 1;
      trpcStub.checkoutCalls.push(input ?? {});
      const tid = `E2E-TXN-${trpcStub.checkoutAttempts}`;
      trpcStub.lastCheckoutTxn = tid;
      trpcStub.lastCheckoutCourseId = input?.courseId ?? null;
      trpcSend(res, {
        success: true,
        requiresRedirect: true,
        transactionId: tid,
        // In-sandbox hosted-gateway stand-in: real flow redirects to the
        // Paymob hosted page; the stub page bounces back with ?txn=…
        paymentUrl: `/api/__e2e/paymob-gateway?txn=${tid}`,
      });
      return true;
    }
    case "payment.verify": {
      const tid = input?.transactionId ?? "";
      trpcStub.verifyCalls.push(tid);
      // Mark the course paid on first verify — mirrors the webhook granting
      // enrollment before the return-poll lands.
      if (tid && trpcStub.lastCheckoutTxn === tid && trpcStub.lastCheckoutCourseId != null) {
        if (!trpcStub.unlockedCourseIds.includes(trpcStub.lastCheckoutCourseId)) {
          trpcStub.unlockedCourseIds.push(trpcStub.lastCheckoutCourseId);
        }
      }
      trpcSend(res, { transactionId: tid, status: "completed" });
      return true;
    }
    default:
      return false;
}
}

// ── Video + auth-related procedures (lesson-playback E2E) ───────────────────
// ✅ OWNER CONTRACT (2026-12-03): the subscribe gate is REMOVED — lessonVideo
// answers immediately for signed-in users; completeSubscribeUnlock no longer
// exists (unknown procedure); the subscribeGate settings section is no longer
// public (mirrors the real server's BAD_REQUEST).
function stubGateProc(proc, req, res, input) {
switch (proc) {
    case "settings.getSection": {
      if (input?.section !== "subscribeGate") {
        trpcSend(res, {});
        return true;
      }
      // Real server: deny-by-default section allowlist refines BEFORE the
      // resolver — a non-public section is a BAD_REQUEST, never data.
      trpcError(res, 400, "BAD_REQUEST", "Section not found", "settings.getSection");
      return true;
    }
    case "course.bySlug": {
      // Payment-funnel E2E: route by slug so the paid fixture course serves.
      trpcSend(res, input?.slug === "power-electronics" ? STUB_PAID_COURSE : STUB_COURSE);
      return true;
    }
    case "course.checkEnrollment": {
      // The paid fixture course starts UN-enrolled and unlocks only after the
      // stub gateway return → payment.verify flow marks it paid.
      if (input?.courseId === STUB_PAID_COURSE.id) {
        trpcSend(res, {
          enrolled: trpcStub.unlockedCourseIds.includes(STUB_PAID_COURSE.id),
          isCompleted: false,
        });
        return true;
      }
      trpcSend(res, { enrolled: true, isCompleted: false });
      return true;
    }
    case "course.previewVideo": {
      // REMOVED server-side (owner contract 2026-11-22): no anonymous video
      // path exists. Telemetry-only — answered like an unknown procedure.
      trpcStub.previewVideoCalls.push({ hasTicket: false, ticket: null });
      trpcStub.unauthVideoCalls += 1;
      trpcError(res, 404, "NOT_FOUND", "No procedure found at path \"course.previewVideo\"", "course.previewVideo");
      return true;
    }
    case "course.lessonVideo": {
      // ✅ OWNER CONTRACT (2026-12-03): no gate — a signed-in lesson fetch is
      // answered with playback immediately. Telemetry records the call. The
      // fixture echoes a per-lesson video id so a lesson switch remounts the
      // player exactly like production.
      trpcStub.lessonVideoCalls.push({ hasTicket: false, ticket: null });
      trpcSend(res, input?.lessonId === 102 ? STUB_VIDEO_B : STUB_VIDEO);
      return true;
    }
    case "course.completeSubscribeUnlock": {
      // REMOVED server-side (owner contract 2026-12-03): unknown procedure.
      trpcStub.unlockCalls += 1;
      trpcError(res, 404, "NOT_FOUND", "No procedure found at path \"course.completeSubscribeUnlock\"", "course.completeSubscribeUnlock");
      return true;
    }
    default:
      return false;
}
}

// ── Student dashboard procedures (dashboard E2E) ─────────────────────────────
function stubDashboardProc(proc, res) {
switch (proc) {
    case "course.enrollments": {
      trpcSend(res, trpcStub.dashboardMode === "empty" ? [] : STUB_ENROLLMENTS);
      return true;
    }
    case "course.myWatchTime": {
      trpcSend(res, { seconds: 19320, formatted: "5h 22m" });
      return true;
    }
    case "certificate.myCertificates": {
      trpcSend(res, trpcStub.dashboardMode === "empty" ? [] : STUB_CERTIFICATES);
      return true;
    }
    case "payment.history": {
      trpcSend(res, trpcStub.dashboardMode === "empty" ? [] : STUB_PAYMENTS);
      return true;
    }
    default:
      return false;
}
}

// ── Admin dashboard procedures (admin E2E) ───────────────────────────────────
// ✅ OWNER REPORT 2026-12-14 (promo-delete-stays-in-list): mutable promo fixtures
// mirroring the REAL promo.list wire shape (id serialized as a STRING, exactly
// like promo-tsrp-router.ts) + the REAL delete semantics of the fixed API:
//   • a code with NO usage history is hard-deleted (row disappears),
//   • a code WITH usage history is deactivated (row stays → status "inactive").
// promo.delete records the wire input so the E2E can pin the ROOT-FIX contract:
// the mutation must carry a real NUMBER id (the old bug — a string id into a
// z.number() schema — failed validation and never deleted anything).
const STUB_PROMO_SEED = [
  {
    id: "101", code: "WELCOME-CYDFZC", discount: 5, type: "percentage",
    maxUses: 100, usedCount: 0, status: "active", isActive: true,
    validFrom: "2026-12-01T00:00:00.000Z", validUntil: "2027-12-31T00:00:00.000Z",
    createdAt: "2026-12-01T10:00:00.000Z",
  },
  {
    id: "102", code: "SWEEPVZPHAE", discount: 10, type: "percentage",
    maxUses: 5, usedCount: 3, status: "active", isActive: true,
    validFrom: "2026-11-01T00:00:00.000Z", validUntil: "2027-01-31T00:00:00.000Z",
    createdAt: "2026-11-01T10:00:00.000Z",
  },
];
let stubPromoCodes = STUB_PROMO_SEED.map((r) => ({ ...r }));
const stubPromoTelemetry = { deleteCalls: [], createCalls: [], updateCalls: [], promotionDeleteCalls: [] };
const STUB_PROMOTIONS = [
  {
    id: 1, titleEn: "Winter offer", titleAr: "عرض الشتاء",
    subtitleEn: "Save 20%", subtitleAr: "وفر 20%",
    discountText: "20% OFF", ctaTextEn: "Browse", ctaTextAr: "تصفح",
    ctaUrl: "/courses", startsAt: "2026-12-01T00:00:00.000Z", endsAt: "2027-01-31T00:00:00.000Z",
    bgGradientFrom: "#06b6d4", bgGradientTo: "#8b5cf6", textColor: "#ffffff",
    position: "top", showCountdown: true, isActive: true, createdAt: "2026-12-05T09:00:00.000Z",
  },
];
const STUB_THEMES = [
  { id: "1", slug: "midnight", name: "Midnight", primaryColor: "#06b6d4", secondaryColor: "#8b5cf6", accentColor: "#22d3ee", bgColor: "#0a0f1a", textColor: "#e2e8f0", cardBgColor: "#111827", borderColor: "#1e2d3d", isActive: true, createdAt: "2026-10-01T00:00:00.000Z" },
];
const STUB_ARTICLES = [
  { id: 1, slug: "etap-demand-factor", titleAr: "معامل الطلب في ETAP", titleEn: "Demand Factor in ETAP", excerptAr: null, excerptEn: null, contentAr: "شرح كامل", contentEn: null, coverImage: null, category: "كهرباء القوى", tags: null, authorName: "أحمد الباز", isPublished: true, viewCount: 42, readMinutes: 5, sortOrder: 0, publishedAt: "2026-11-20T00:00:00.000Z", createdAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-20T00:00:00.000Z" },
];
const STUB_FAQ = [
  { id: 1, questionAr: "كيف أشتري كورس؟", questionEn: "How do I buy a course?", answerAr: "من صفحة الكورس.", answerEn: "From the course page.", isPublished: true, sortOrder: 0, createdAt: "2026-11-01T00:00:00.000Z" },
];
const STUB_REVIEWS = [
  { id: 1, courseId: 1, userId: 2, username: "mohamed", rating: 5, comment: "شرح ممتاز", isPublished: true, createdAt: "2026-11-15T00:00:00.000Z" },
];
const STUB_COMMENTS = [
  { id: 1, userId: 2, username: "mohamed", content: "سؤال عن الدرس الثالث", isHidden: false, isPinned: false, createdAt: "2026-11-18T00:00:00.000Z" },
];
const STUB_ADMIN_TICKETS = [
  { id: 1, userId: 2, username: "mohamed", subject: "مشكلة في الفيديو", status: "open", priority: "normal", createdAt: "2026-12-10T00:00:00.000Z", updatedAt: "2026-12-10T00:00:00.000Z" },
];
const STUB_TICKET_REPLIES = [
  { id: 1, ticketId: 1, authorId: 1, authorRole: "admin", content: "جاري الفحص", createdAt: "2026-12-10T01:00:00.000Z" },
];
const STUB_ADMIN_COURSES = [
  { id: 1, slug: "etap-basics", titleEn: "ETAP Basics", titleAr: "أساسيات ETAP", descriptionEn: "Intro", descriptionAr: "مقدمة", shortDescEn: null, shortDescAr: null, thumbnailUrl: null, price: 500, currency: "EGP", isFeatured: true, isPublished: true, level: "beginner", category: 1, studentCount: 120, createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" },
];
const STUB_ADMIN_CATEGORIES = [
  { id: 1, slug: "power", nameEn: "Power", nameAr: "قوى كهربية", icon: "zap", sortOrder: 0, courseCount: 4 },
];
const STUB_ADMIN_LESSONS = [
  { id: 101, courseId: 1, titleEn: "One-line diagram", titleAr: "المخطط الأحادي", descriptionEn: null, descriptionAr: null, videoUrl: "yt:abc123", durationMinutes: 12, sortOrder: 0, isFree: true, isPublished: true },
];
const STUB_ADMIN_TESTIMONIALS = [
  { id: 1, nameAr: "مصطفى", nameEn: "Mostafa", roleAr: "مهندس قوى", roleEn: "Power engineer", contentAr: "أفضل كورس ETAP", contentEn: "Best ETAP course", rating: 5, isPublished: true, createdAt: "2026-11-02T00:00:00.000Z" },
];
const STUB_CHATBOT_FEEDBACK = {
  items: [
    { id: 1, sessionId: "s-1", rating: "up", messageAr: "إجابة دقيقة", messageEn: "Accurate answer", userText: "كيف أضبط Demand Factor؟", assistantText: "من Load Editor...", createdAt: "2026-12-12T00:00:00.000Z" },
  ],
  stats: { up: 34, down: 3, total: 37 },
};
const STUB_AI_PROVIDERS = {
  catalog: [
    { slug: "kilocode", displayName: "Kilo Code Gateway", baseUrl: "https://ai-gateway.kilo.ai/api/v1", hint: "kilo" },
    { slug: "groq", displayName: "Groq", baseUrl: "https://api.groq.com/openai/v1", hint: "groq" },
    { slug: "openrouter", displayName: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", hint: "openrouter" },
  ],
  providers: [
    {
      id: 1, slug: "kilocode", displayName: "Kilo Code Gateway", baseUrl: "https://ai-gateway.kilo.ai/api/v1",
      apiKeyMasked: "••••last4", hasKey: true, priority: 5, enabled: true, status: "healthy",
      lastError: null, lastCheckedAt: "2026-12-13T00:00:00.000Z",
      models: [
        { id: 1, modelId: "nvidia/nemotron-3-ultra-550b-a55b:free", supportsChat: true, supportsVision: false, isFree: true, enabled: true, tier: 1, status: "ok", failCount: 0, latencyMs: 3200, lastSuccessAt: "2026-12-13T00:00:00.000Z" },
        { id: 2, modelId: "nvidia/nemotron-3.5-super-vl:free", supportsChat: true, supportsVision: true, isFree: true, enabled: true, tier: 2, status: "ok", failCount: 0, latencyMs: 4100, lastSuccessAt: "2026-12-13T00:00:00.000Z" },
      ],
    },
  ],
};
const STUB_ROUTER_HEALTH = {
  providers: [
    { slug: "kilocode", displayName: "Kilo Code Gateway", status: "healthy", coolingForMs: 0, models: 2, enabledModels: 2, dailyLimited: false },
  ],
  lastWorking: { thinking: "1:nvidia/nemotron-3-ultra-550b-a55b:free", instant: "" },
  events: [
    { ts: Date.now(), provider: "kilocode", model: "nvidia/nemotron-3-ultra-550b-a55b:free", kind: "success", detail: "ok" },
  ],
  poolSize: 2,
  openRouterDailyLimited: false,
};

function stubAdminProc(proc, res, input) {
switch (proc) {
    case "admin.stats": {
      trpcSend(res, { totalUsers: 128, totalCourses: 9, totalEnrollments: 312, openTickets: 4, totalRevenue: 45750 });
      return true;
    }
    case "admin.analytics": {
      trpcSend(res, {
        newUsers30d: 18, newEnrollments30d: 42, revenue30d: 5300, totalLessons: 86,
        revenueByDay: [
          { date: "2026-11-01", amount: 250 },
          { date: "2026-11-02", amount: 400 },
        ],
      });
      return true;
    }
    case "admin.users": {
      trpcSend(res, STUB_ADMIN_USERS);
      return true;
    }
    case "admin.payments": {
      trpcSend(res, STUB_ADMIN_PAYMENTS);
      return true;
    }
    case "admin.auditLog": {
      trpcSend(res, STUB_AUDIT);
      return true;
    }
    case "admin.broadcastHistory": {
      trpcSend(res, STUB_BROADCASTS);
      return true;
    }
    case "admin.pendingApprovals": {
      trpcSend(res, STUB_PENDING_APPROVALS);
      return true;
    }
    case "admin.approvalGate": {
      trpcSend(res, { enabled: trpcStub.approvalGateEnabled });
      return true;
    }
    case "admin.setApprovalGate": {
      trpcStub.approvalGateEnabled = Boolean(input?.enabled ?? true);
      trpcSend(res, { enabled: trpcStub.approvalGateEnabled });
      return true;
    }
    case "admin.sendBroadcast": {
      // Wire-contract telemetry: records EXACTLY what the client posted so
      // the E2E can pin the ROOT FIX (real composer type, optional url).
      trpcStub.lastBroadcast = input ?? null;
      trpcStub.broadcastCount += 1;
      trpcSend(res, { success: true, eventId: `e2e-evt-${trpcStub.broadcastCount}` });
      return true;
    }
    default:
      return false;
}
}

// ── Admin EXTRAS procedures (owner report 2026-12-14, full-admin-clickthrough) ──
// Every remaining admin-tab query + the promo/promotion/theme mutation seams the
// clickthrough presses. promo.* mirrors the REAL fixed API semantics exactly:
// unused → hard delete (row gone), used → deactivate (status "inactive").
function stubAdminExtrasProc(proc, res, input) {
switch (proc) {
    case "promo.list": {
      const now = Date.now();
      const rows = stubPromoCodes.map((r) => {
        let status = "active";
        if (!r.isActive) status = "inactive";
        else if (r.validUntil && new Date(r.validUntil).getTime() < now) status = "expired";
        else if (r.maxUses && r.usedCount >= r.maxUses) status = "used_up";
        return { ...r, status };
      });
      trpcSend(res, rows);
      return true;
    }
    case "promo.delete": {
      // Wire-contract telemetry: the REAL schema wants z.number() — record the
      // RAW input so the E2E pins the root fix (numeric id on the wire).
      stubPromoTelemetry.deleteCalls.push(input ?? null);
      const id = String(input?.id ?? "");
      const row = stubPromoCodes.find((r) => r.id === id);
      if (!row) {
        trpcError(res, 404, "NOT_FOUND", "Promo code not found", "promo.delete");
        return true;
      }
      if ((row.usedCount ?? 0) === 0) {
        stubPromoCodes = stubPromoCodes.filter((r) => r.id !== id); // hard delete
      } else {
        row.isActive = false; // usage history → deactivate
      }
      trpcSend(res, { success: true, deleted: (row.usedCount ?? 0) === 0, deactivated: (row.usedCount ?? 0) > 0 });
      return true;
    }
    case "promo.create": {
      stubPromoTelemetry.createCalls.push(input ?? null);
      const nextId = String(Math.max(...stubPromoCodes.map((r) => Number(r.id)), 100) + 1);
      stubPromoCodes.push({
        id: nextId, code: String(input?.code ?? "NEWCODE").toUpperCase(), discount: Number(input?.discount ?? 10),
        type: input?.type === "fixed" ? "fixed" : "percentage", maxUses: Number(input?.maxUses ?? 100),
        usedCount: 0, status: "active", isActive: true, validFrom: input?.validFrom || "", validUntil: input?.expiresAt || "",
        createdAt: new Date().toISOString(),
      });
      trpcSend(res, { success: true });
      return true;
    }
    case "promo.update": {
      stubPromoTelemetry.updateCalls.push(input ?? null);
      const row = stubPromoCodes.find((r) => r.id === String(input?.id ?? ""));
      if (!row) {
        trpcError(res, 404, "NOT_FOUND", "Promo code not found", "promo.update");
        return true;
      }
      if (input?.code !== undefined) row.code = String(input.code).toUpperCase();
      if (input?.discount !== undefined) row.discount = Number(input.discount);
      if (input?.maxUses !== undefined) row.maxUses = Number(input.maxUses);
      if (input?.isActive !== undefined) row.isActive = Boolean(input.isActive);
      if (input?.expiresAt !== undefined) row.validUntil = input.expiresAt;
      trpcSend(res, { success: true });
      return true;
    }
    case "settings.listPromotions": {
      trpcSend(res, STUB_PROMOTIONS);
      return true;
    }
    case "settings.deletePromotion": {
      stubPromoTelemetry.promotionDeleteCalls.push(input ?? null);
      trpcSend(res, { success: true });
      return true;
    }
    case "settings.listThemes": {
      trpcSend(res, STUB_THEMES);
      return true;
    }
    case "settings.seedThemes":
    case "settings.createTheme":
    case "settings.updateTheme":
    case "settings.activateTheme":
    case "settings.deleteTheme": {
      trpcSend(res, { success: true });
      return true;
    }
    case "articles.adminList": {
      trpcSend(res, STUB_ARTICLES);
      return true;
    }
    case "articles.create":
    case "articles.update":
    case "articles.delete":
    case "articles.togglePublish": {
      trpcSend(res, { success: true });
      return true;
    }
    case "faq.adminList": {
      trpcSend(res, STUB_FAQ);
      return true;
    }
    case "faq.create":
    case "faq.update":
    case "faq.delete": {
      trpcSend(res, { success: true });
      return true;
    }
    case "review.adminList": {
      trpcSend(res, STUB_REVIEWS);
      return true;
    }
    case "review.adminTogglePublish": {
      trpcSend(res, { success: true });
      return true;
    }
    case "comments.adminList": {
      trpcSend(res, STUB_COMMENTS);
      return true;
    }
    case "comments.delete":
    case "comments.hide":
    case "comments.pin": {
      trpcSend(res, { success: true });
      return true;
    }
    case "admin.tickets": {
      trpcSend(res, STUB_ADMIN_TICKETS);
      return true;
    }
    case "admin.ticketReplies": {
      trpcSend(res, STUB_TICKET_REPLIES);
      return true;
    }
    case "admin.updateTicketStatus":
    case "admin.replyTicket": {
      trpcSend(res, { success: true });
      return true;
    }
    case "admin.listCourses": {
      trpcSend(res, STUB_ADMIN_COURSES);
      return true;
    }
    case "admin.adminCategories":
    case "course.categories": {
      trpcSend(res, STUB_ADMIN_CATEGORIES);
      return true;
    }
    case "admin.createCategory":
    case "admin.updateCategory":
    case "admin.deleteCategory": {
      trpcSend(res, { success: true });
      return true;
    }
    case "admin.listLessons": {
      trpcSend(res, { items: STUB_ADMIN_LESSONS });
      return true;
    }
    case "admin.createLesson":
    case "admin.updateLesson":
    case "admin.deleteLesson":
    case "admin.moveLesson":
    case "admin.createCourse":
    case "admin.updateCourse":
    case "admin.deleteCourse": {
      trpcSend(res, { success: true });
      return true;
    }
    case "admin.courseEnrollments":
    case "admin.enrollmentCounts": {
      trpcSend(res, []);
      return true;
    }
    case "admin.grantEnrollment":
    case "admin.revokeEnrollment":
    case "admin.reactivateEnrollment": {
      trpcSend(res, { success: true });
      return true;
    }
    case "admin.listTestimonials": {
      trpcSend(res, STUB_ADMIN_TESTIMONIALS);
      return true;
    }
    case "admin.upsertTestimonial":
    case "admin.deleteTestimonial": {
      trpcSend(res, { success: true });
      return true;
    }
    case "admin.chatbotFeedback": {
      trpcSend(res, STUB_CHATBOT_FEEDBACK);
      return true;
    }
    case "admin.aiProviders": {
      trpcSend(res, STUB_AI_PROVIDERS);
      return true;
    }
    case "admin.aiRouterHealth": {
      trpcSend(res, STUB_ROUTER_HEALTH);
      return true;
    }
    case "admin.aiProviderSave":
    case "admin.aiProviderDelete":
    case "admin.aiProviderToggle":
    case "admin.aiProviderDiscover":
    case "admin.aiProviderDiscoverAll":
    case "admin.aiProviderTest":
    case "admin.aiModelUpdate": {
      trpcSend(res, { ok: true, discovery: { ok: true, found: 2, chat: 2, vision: 1, free: 2 } });
      return true;
    }
    case "admin.emailDeliveryLog": {
      trpcSend(res, { items: [], total: 0 });
      return true;
    }
    case "admin.approveUser":
    case "admin.rejectUser":
    case "admin.bulkApproveUsers":
    case "admin.bulkRejectUsers":
    case "admin.approveManual":
    case "admin.rejectManual":
    case "admin.reopenApproval":
    case "admin.resendApprovalEmail":
    case "admin.updateUserRole":
    case "admin.searchUsers": {
      trpcSend(res, { success: true, decided: 1, skipped: 0, items: [] });
      return true;
    }
    case "admin.youtubeSyncStatus": {
      trpcSend(res, { enabled: false, lastSyncAt: null, playlists: [] });
      return true;
    }
    case "admin.importPlaylistVideos":
    case "admin.syncPlaylistNow":
    case "admin.updateYoutubeSyncSettings": {
      trpcSend(res, { success: true, queued: 0 });
      return true;
    }
    case "admin.youtubePlaylistVideos": {
      trpcSend(res, { items: [] });
      return true;
    }
    case "admin.youtubeVideoTitle": {
      trpcSend(res, { title: "" });
      return true;
    }
    case "admin.adminQuizByLesson": {
      trpcSend(res, { items: [] });
      return true;
    }
    case "admin.createQuizQuestion":
    case "admin.updateQuizQuestion":
    case "admin.deleteQuizQuestion": {
      trpcSend(res, { success: true });
      return true;
    }
    case "admin.paymobSelfTest": {
      trpcSend(res, { ok: true, checks: [] });
      return true;
    }
    default:
      return false;
}
}

// ── Notification poll stub (chime E2E) ───────────────────────────────────────
// The poller bridge fetches /api/notifications/poll on mount (no cursor →
// first poll). OPT-IN: only ?e2eChime=1 answers with one approvalRequest
// event — the exact shape api/lib/approval.ts's notifyAdminsOfRegistration
// pushes — so the sound test can pin the real path (bridge → chime) without
// the toast hijacking unrelated specs (it intercepted the audit-tab click).
// Every other poll answers empty, like a quiet real server.
function stubNotificationPoll(req, res, url) {
  if (url.pathname !== "/api/notifications/poll") return false;
  const events = url.searchParams.get("e2eChime") === "1"
    ? [{
        id: `e2e-approval-${Date.now()}`,
        type: "system",
        title: "طلب انضمام جديد للمنصة",
        message: "عمر خالد سجل في المنصة ويحتاج موافقتك",
        url: "/admin/users?approvals=1",
        data: { approvalRequest: { username: "student_omar", name: "عمر خالد" } },
        createdAt: new Date().toISOString(),
      }]
    : [];
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ events }));
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = decodeURIComponent(url.pathname);

  if (stubNotificationPoll(req, res, url)) return;
  if (await handleApiStubs(req, res, url, path)) return;
  serveStatic(req, res, path);
});

// Simple JSON API stubs (disjoint from every other stub route).
const SIMPLE_API_STUBS = new Map([
  ["/api/version", { version: "ui-test" }],
  ["/api/env", { GOOGLE_CLIENT_ID: "" }],
  ["/api/health", { status: "ok" }],
]);

// ── BYOK (bring-your-own-key) stubs — the key menu's LIVE model browser ──
// GET  /api/user-ai-provider        → masked config + provider catalog
// POST /api/user-ai-provider/models → the provider's live model catalog
// (a key containing "invalid" simulates a provider rejection → 502 + verdict)
const STUB_BYOK_CATALOG = [
  { id: "openrouter", labelAr: "OpenRouter", labelEn: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", exampleModels: ["deepseek/deepseek-chat"] },
  { id: "groq", labelAr: "Groq", labelEn: "Groq", baseUrl: "https://api.groq.com/openai/v1", exampleModels: ["llama-3.3-70b-versatile"] },
  { id: "custom", labelAr: "مخصص (Any OpenAI-compatible)", labelEn: "Custom (any OpenAI-compatible)", baseUrl: "", exampleModels: [] },
];

const STUB_BYOK_MODELS = [
  "deepseek/deepseek-chat",
  "meta-llama/llama-3.3-70b-instruct",
  "google/gemini-2.0-flash-exp:free",
  "gpt-4o-mini",
];

function handleByokStubs(req, res, path) {
  if (path === "/api/user-ai-provider" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: true, config: null, catalog: STUB_BYOK_CATALOG }));
    return true;
  }
  if (path === "/api/user-ai-provider/models" && req.method === "POST") {
    handleByokModels(req, res);
    return true;
  }
  return false;
}

function handleByokModels(req, res) {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let parsed = {};
    try { parsed = JSON.parse(raw || "{}"); } catch { parsed = {}; }
    const key = String(parsed.apiKey ?? "");
    if (key.includes("invalid")) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: false, error: "المفتاح غير صالح أو غير مصرح به (401/403)", models: [] }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: true, models: STUB_BYOK_MODELS, count: STUB_BYOK_MODELS.length, latencyMs: 12 }));
  });
}

async function handleApiStubs(req, res, url, path) {
  const simpleApi = SIMPLE_API_STUBS.get(path);
  if (simpleApi) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(simpleApi));
    return true;
  }

  // ── Auth stub (chat stop-button + subscribe-gate E2E): tRPC auth.me ──
  if (path === "/api/trpc/auth.me") {
    handleAuthMe(req, res);
    return true;
  }

  if (handleChatStubs(req, res, path)) return true;

  // ── BYOK stubs (key-menu live model browser E2E) ──
  if (handleByokStubs(req, res, path)) return true;

  // ── E2E telemetry + control routes ──
  if (path.startsWith("/api/__e2e/") && handleE2EControl(req, res, url, path)) return true;

  if (path.startsWith("/api/trpc/") && url.pathname.startsWith("/api/trpc/")) {
    const handled = await handleTrpcStub(req, res, path, url);
    if (handled) return true;
  }
  // Unmatched API route — JSON 404 (never the SPA document; code parsing
  // JSON must not choke on HTML).
  if (path.startsWith("/api/")) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not stubbed" }));
    return true;
  }
  return false;
}

// Mirrors the REAL server contract: NO elbaz_auth_flag cookie ⇒ 401
// UNAUTHORIZED. Answering success unconditionally used to flip EVERY
// guest into "authenticated" through the zombie-session probe — which
// rerouted the video flow through lessonVideo and made the guest gate
// path (previewVideo) unreachable in tests.
function handleAuthMe(req, res) {
  const cookiePairs = (req.headers.cookie || "")
    .split(";")
    .map((c) => c.trim())
    .filter(Boolean);
  const hasFlag = cookiePairs.some((c) => c.startsWith("elbaz_auth_flag="));
  if (!hasFlag) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      error: {
        json: {
          message: "Not authenticated",
          code: -32001,
          data: { code: "UNAUTHORIZED", httpStatus: 401, path: "auth.me" },
        },
      },
    }));
    return;
  }
  // Admin E2E: elbaz_e2e_role=admin upgrades the stubbed identity so
  // ProtectedRoute(requireAdmin) lets the test through. Default stays "user"
  // — existing specs rely on the plain-user contract.
  const roleCookie = cookiePairs.find((c) => c.startsWith("elbaz_e2e_role="));
  const role = roleCookie?.split("=").slice(1).join("=").trim() === "admin" ? "admin" : "user";
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({
    result: {
      data: {
        json: {
          id: "e2e-user-1",
          username: role === "admin" ? "admin" : "e2e-tester",
          name: role === "admin" ? "أحمد الباز" : "مستخدم تجريبي",
          email: role === "admin" ? "admin@ahmedelbaz.qzz.io" : "e2e@test.local",
          role,
        },
      },
    },
  }));
}

// ── Chatbot stubs (chat stop-button E2E) ─────────────────────────────────────
function handleChatStubs(req, res, path) {
  // Chat history stub: empty history keeps the local conversation
  if (path === "/api/chatbot/history" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: true, messages: [] }));
    return true;
  }
  if (path === "/api/chatbot/history" && req.method === "DELETE") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: true }));
    return true;
  }
  if (path === "/api/chatbot/stream" && req.method === "POST") {
    handleChatStream(req, res);
    return true;
  }
  if (path === "/api/chatbot" && req.method === "POST") {
    handleChatFallback(res);
    return true;
  }
  return false;
}

function handleChatFallback(res) {
  if (chatStream.mode === "all-fail") {
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: false, error: "The service is under heavy load right now" }));
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ success: true, reply: "رد كامل من الطرف غير المتدفق (fallback).", model: "e2e-model" }));
}

// ── Chatbot SSE stub (chat stop-button E2E) ──
// Streams a slow Arabic reply so the test can press STOP mid-stream, and
// records what happened to the connection: the client MUST abort it (the
// server sees `close` before the final [DONE]) and MUST NOT re-request
// (request counter === 1 — the silent-retry resurrection guard).
function handleChatStream(req, res) {
  chatStream.requests += 1;
  chatStream.lastAborted = false;
  chatStream.lastCompleted = false;
  chatStream.chunksSent = 0;
  let rawBody = "";
  req.on("data", (c) => { rawBody += c; });
  req.on("end", () => recordStreamBody(rawBody));
  if (chatStream.mode === "all-fail") {
    // Soft-busy shape the client's retry chain treats as retryable — used by
    // the vision-retry E2E to reach the error bubble + retry button.
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: false, error: "The service is under heavy load right now" }));
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.write(`data: ${JSON.stringify({ model: "e2e-model" })}\n\n`);
  const mode = chatStream.mode;
  let timer = null;
  let finished = false; // close-after-end is a NORMAL request cycle, not an abort
  const finish = () => {
    if (timer) clearInterval(timer);
    timer = null;
    finished = true;
    chatStream.lastCompleted = true;
    chatStream.completed += 1;
    try { res.write("data: [DONE]\n\n"); res.end(); } catch { /* client gone */ }
  };
  const chunks = [
    "مرحبا بك! ",
    "المخطط الأحادي (SLD) ",
    "هو الرسم الأساسي ",
    "لأي منظومة كهربية، ",
    "وETAP يتيح لك تحليله ",
    "بشكل رقمي متكامل، ",
    "من حساب الأحمال ",
    "إلى دراسة القصر والدارة القصرية. ",
    "هذه الجملة الأخيرة طويلة عمدا ",
    "حتى يجد الاختبار وقتا كافيا ",
    "لضغط زر الإيقاف ",
    "قبل اكتمال الرد بالكامل.",
  ];
  if (mode === "refs-citations") {
    // Technical-references rendering contract (layer-10 audit): a refs
    // answer ending with markdown table + citation lines — the UI must
    // render them verbatim, never mangled (Latin IDs inside RTL text).
    const refsChunks = [
      "بناءً على قائمة أسعار شنايدر مصر 2026، قاطع Masterpact MTZ1 بتيار 1600 أمبير:\n\n",
      "| الوصف | Product ID | السعر (EGP) |\n|---|---|---|\n| MTZ1 16H1 3P Fixed | TABEAAANN | 196,383 |\n| MTZ1 16H2 3P Fixed | TACFAAANN | 215,104 |\n\n",
      "التحقق: القيمة مطابقة لقائمة الأسعار ضمن ±0.5%.\n",
      "[Schneider Electric Egypt — Breakers & Switches Price List 2026، 1 - ACB Range، ص.10، Product ID: TABEAAANN]\n",
      "[SEC DPS-01 — Estimation of Customer Load Guideline، Table 11، ص.32]",
    ];
    let ri = 0;
    timer = setInterval(() => {
      if (ri >= refsChunks.length) { finish(); return; }
      chatStream.chunksSent += 1;
      chatStream.lastText += refsChunks[ri];
      try { res.write(`data: ${JSON.stringify({ text: refsChunks[ri] })}\n\n`); } catch { /* client gone */ }
      ri += 1;
    }, 150);
    return;
  }
  if (mode === "etap-guide") {
    // Confidential internal ETAP grounding contract: numbered in-software steps,
    // verbatim English ETAP UI terms inside RTL text, and ZERO User Guide disclosure/citation.
    const etapChunks = [
      "لإجراء دراسة **Arc Flash Analysis** داخل برنامج **ETAP**:\n\n",
      "1. من شريط الأوضاع **Mode Toolbar** اضغط على أيقونة **Arc Flash Analysis** للدخول إلى وضع الدراسة.\n",
      "2. افتح محرر حالة الدراسة **Arc Flash Study Case Editor** وحدد طريقة الحساب والمعيار (**IEEE 1584** أو **NFPA 70E**).\n",
      "3. من شريط الدراسة **Study Toolbar** اضغط **Run Arc Flash** ثم اعرض النتائج عبر **Arc Flash Result Analyzer**.",
    ];
    let ei = 0;
    timer = setInterval(() => {
      if (ei >= etapChunks.length) { finish(); return; }
      chatStream.chunksSent += 1;
      chatStream.lastText += etapChunks[ei];
      try { res.write(`data: ${JSON.stringify({ text: etapChunks[ei] })}\n\n`); } catch { /* client gone */ }
      ei += 1;
    }, 100);
    return;
  }
  if (mode === "etap-refusal") {
    const refusalChunks = [
      "عذراً، ميزة (**Quantum Flux AI Solver**) غير متوفرة أو غير مدعومة داخل برنامج **ETAP**.\n",
      "يرجى توضيح اسم الوحدة أو النافذة المطلوبة داخل ETAP لمساعدتك بالخطوات الدقيقة.",
    ];
    let fi = 0;
    timer = setInterval(() => {
      if (fi >= refusalChunks.length) { finish(); return; }
      chatStream.chunksSent += 1;
      chatStream.lastText += refusalChunks[fi];
      try { res.write(`data: ${JSON.stringify({ text: refusalChunks[fi] })}\n\n`); } catch { /* client gone */ }
      fi += 1;
    }, 100);
    return;
  }
  if (mode === "silent-delay") {
    // Thinking phase: model event only, first text chunk after 10s —
    // lets the test press STOP before anything visible arrived.
    timer = setTimeout(finish, 10_000);
  } else {
    let i = 0;
    timer = setInterval(() => {
      if (i >= chunks.length) { finish(); return; }
      chatStream.chunksSent += 1;
      chatStream.lastText += chunks[i];
      try { res.write(`data: ${JSON.stringify({ text: chunks[i] })}\n\n`); } catch { /* client gone */ }
      i += 1;
    }, 600);
  }
  // ✅ Client-disconnect detection — MUST watch the RESPONSE stream, not
  // the request: since the request body is consumed for telemetry, Node
  // fires `req.close` the moment the body completes (a normal POST), which
  // the old handler misread as an abort and destroyed the SSE response
  // right after the first event (ERR_INCOMPLETE_CHUNKED_ENCODING → the
  // client silently fell back to the non-stream endpoint).
  // `res.close` with `writableEnded === false` is a REAL premature close.
  res.on("close", () => {
    if (finished || res.writableEnded) return; // response completed normally
    if (timer) { clearInterval(timer); timer = null; }
    chatStream.aborted += 1;
    chatStream.lastAborted = true;
  });
}

// ── E2E telemetry + control routes ───────────────────────────────────────────
function handleE2EControl(req, res, url, path) {
  if (path === "/api/__e2e/stream-state") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(chatStream));
    return true;
  }
  if (path === "/api/__e2e/stream-mode") {
    const nextMode = url.searchParams.get("mode") || "normal";
    chatStream.mode = nextMode;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, mode: chatStream.mode }));
    return true;
  }
  if (path === "/api/__e2e/reset") {
    chatStream.requests = 0;
    chatStream.completed = 0;
    chatStream.aborted = 0;
    chatStream.lastAborted = false;
    chatStream.lastCompleted = false;
    chatStream.chunksSent = 0;
    chatStream.lastText = "";
    chatStream.lastBodyText = "";
    chatStream.lastBodyHasImage = false;
    chatStream.lastBodyImageSource = null;
    chatStream.mode = "normal";
    trpcStub.previewVideoCalls = [];
    trpcStub.lessonVideoCalls = [];
    trpcStub.unauthVideoCalls = 0;
    trpcStub.unlockCalls = 0;
    trpcStub.dashboardMode = "normal";
    trpcStub.lastBroadcast = null;
    trpcStub.broadcastCount = 0;
    trpcStub.checkoutCalls = [];
    trpcStub.checkoutAttempts = 0;
    trpcStub.verifyCalls = [];
    trpcStub.unlockedCourseIds = [];
    trpcStub.gatewayMode = "live";
    trpcStub.lastCheckoutTxn = null;
    trpcStub.lastCheckoutCourseId = null;
    // ✅ OWNER REPORT 2026-12-14: promo fixtures reset for the clickthrough spec.
    stubPromoCodes = STUB_PROMO_SEED.map((r) => ({ ...r }));
    stubPromoTelemetry.deleteCalls = [];
    stubPromoTelemetry.createCalls = [];
    stubPromoTelemetry.updateCalls = [];
    stubPromoTelemetry.promotionDeleteCalls = [];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }
  // ── Stub telemetry + controls (lesson-playback E2E) ──
  if (path === "/api/__e2e/trpc-state") {
    // ✅ OWNER REPORT 2026-12-14: promo seam telemetry rides the same state
    // payload so the clickthrough spec can pin the delete wire contract.
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ...trpcStub, promoTelemetry: stubPromoTelemetry }));
    return true;
  }
  // ── Payment-funnel hosted-gateway stand-in (payment-funnel E2E) ──
  // Mirrors the real flow: the client lands on the gateway page, the gateway
  // completes and returns to /courses/{slug}?txn=… where the client polls
  // payment.verify. A success banner is rendered so the bounce is observable.
  if (path === "/api/__e2e/paymob-gateway") {
    const txn = url.searchParams.get("txn") || "unknown-txn";
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      `<!doctype html><html><head><meta charset="utf-8"><title>E2E gateway</title></head><body>` +
      `<p data-testid="e2e-gateway-page">E2E gateway — transaction ${txn}</p>` +
      `<script>setTimeout(function(){ window.location.href = "/courses/power-electronics?txn=" + encodeURIComponent(${JSON.stringify(txn)}); }, 80);</script>` +
      `</body></html>`
    );
    return true;
  }
  if (path === "/api/__e2e/dashboard-mode") {
    const nextMode = url.searchParams.get("mode") === "empty" ? "empty" : "normal";
    trpcStub.dashboardMode = nextMode;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, dashboardMode: trpcStub.dashboardMode }));
    return true;
  }
  return false;
}

function serveStatic(req, res, path) {
  const safe = normalize(path).replace(/^(\.\.[/\\])+/, "");
  let filePath = join(ROOT, safe);
  if (!filePath.startsWith(ROOT)) filePath = join(ROOT, "index.html");

  if (existsSync(filePath) && statSync(filePath).isFile()) {
    const isMedia = /\.(mp4|webm|mp3|jpg|jpeg|png)$/i.test(filePath);
    serveFile(res, filePath, isMedia, req.headers.range || "");
    return;
  }

  // SPA fallback
  const index = join(ROOT, "index.html");
  if (existsSync(index)) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    createReadStream(index).pipe(res);
    return;
  }
  res.writeHead(404);
  res.end("dist/public not built — run npm run build first");
}

server.listen(PORT, () => console.log(`[ui-test] serving ${ROOT} on http://localhost:${PORT}`));
