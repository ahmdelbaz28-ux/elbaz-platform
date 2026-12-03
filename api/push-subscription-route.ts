import { pushSubscriptions } from "@db/schema";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { resolveOptionalUser } from "./context";
import { logger } from "./lib/logger";
import { getVapidPublicKey, isAllowedPushEndpoint } from "./lib/push-delivery";
import { getDb, withTransaction } from "./queries/connection";

// ─── Web Push subscription management ─────────────────────────────────────────
// Mounted at /api/notifications/push in boot.ts.
//
//   GET  /public-key   → { enabled, publicKey } — the browser needs the VAPID
//                        public key before pushManager.subscribe().
//   POST /subscribe    → upsert this browser's endpoint (auth required — push
//                        notifications are a registered-user feature).
//   POST /unsubscribe  → remove an endpoint (endpoint URL is itself a bearer
//                        capability, so an exact-match delete is safe).

const subscribeSchema = z.object({
  endpoint: z.url().startsWith("https://").max(500)
    // ✅ SECURITY FIX (audit run-1, push-subscription.endpoint
    // .unvalidated-server-side-post): the endpoint becomes a SERVER-SIDE
    // request target on every broadcast — restrict it to real push-service
    // hosts so a registered user cannot point the platform at loopback,
    // link-local, metadata or arbitrary third-party https targets.
    .refine(isAllowedPushEndpoint, { message: "endpoint must belong to a known push service" }),
  keys: z.object({
    p256dh: z.string().min(40).max(300),
    auth: z.string().min(16).max(300),
  }),
  userAgent: z.string().max(300).optional(),
});

/** Per-user subscription cap — each stored row is a permanent outbound-POST
 *  obligation for every broadcast (audit run-1 amplification bound). */
const MAX_SUBSCRIPTIONS_PER_USER = 10;

const unsubscribeSchema = z.object({
  endpoint: z.url().max(500),
});

/** Client telemetry: a PERSISTENT push-registration refusal (device/network
 *  level). Log-only — no DB row, no PII beyond the existing request UA. */
const failureReportSchema = z.object({
  code: z.string().min(2).max(64),
  detail: z.string().max(300).optional(),
});

export const pushSubscriptionRoute = new Hono();

pushSubscriptionRoute.get("/public-key", (c) => {
  const publicKey = getVapidPublicKey();
  return c.json({ enabled: Boolean(publicKey), publicKey });
});

pushSubscriptionRoute.post("/subscribe", async (c) => {
  const user = await resolveOptionalUser(c.req.raw);
  if (!user) {
    return c.json({ error: "Authentication required" }, 401);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const parsed = subscribeSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "Invalid subscription payload" }, 400);
  }

  const { endpoint, keys, userAgent } = parsed.data;
  try {
    const db = getDb();
    // ✅ SECURITY FIX (audit run-1): bound the number of stored endpoints per
    // user so one account cannot register an unbounded fan-out surface.
    // Re-subscribing an existing endpoint (upsert update) is always allowed.
    const [existingEndpoint] = await db
      .select({ userId: pushSubscriptions.userId })
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.endpoint, endpoint))
      .limit(1);
    if (!existingEndpoint) {
      // ✅ SECURITY FIX (audit run-1, fp push-subscribe.user-cap
      // .toctou-insert-race): the cap check and the INSERT are now ONE
      // transaction holding a FOR UPDATE lock on the user's subscription
      // index range (push_sub_user_idx) — concurrent subscribes serialize:
      // the loser re-reads the count AFTER the winner committed and is
      // rejected. The previously separate count-then-insert admitted N
      // concurrent rows past the documented bound.
      const admitted = await withTransaction(async (tx) => {
        const rows = await tx
          .select({ userId: pushSubscriptions.userId })
          .from(pushSubscriptions)
          .where(eq(pushSubscriptions.userId, user.id))
          .for("update");
        if (rows.length >= MAX_SUBSCRIPTIONS_PER_USER) return false;
        await tx
          .insert(pushSubscriptions)
          .values({
            endpoint,
            p256dh: keys.p256dh,
            auth: keys.auth,
            userId: user.id,
            userAgent: (userAgent ?? c.req.header("User-Agent") ?? "").slice(0, 300) || null,
          })
          .onDuplicateKeyUpdate({
            set: {
              p256dh: keys.p256dh,
              auth: keys.auth,
              userId: user.id,
              lastSeenAt: new Date(),
            },
          });
        return true;
      });
      if (!admitted) {
        return c.json({ error: "Too many push subscriptions for this account" }, 429);
      }
    } else {
      // ✅ SECURITY FIX (cfskill audit run-3, U5-01): an endpoint registered to
      // a DIFFERENT user is never re-bound to the caller — the previous
      // onDuplicateKeyUpdate silently re-attributed the victim's row (their
      // notifications were thereafter delivered under the attacker's per-user
      // cap and their device row was remotely claimable by anyone holding the
      // endpoint URL). Same-user re-subscribe (device re-login) stays allowed.
      if (existingEndpoint.userId !== user.id) {
        return c.json({ error: "This endpoint is registered to another account" }, 409);
      }
      await db
        .insert(pushSubscriptions)
        .values({
          endpoint,
          p256dh: keys.p256dh,
          auth: keys.auth,
          userId: user.id,
          userAgent: (userAgent ?? c.req.header("User-Agent") ?? "").slice(0, 300) || null,
        })
        .onDuplicateKeyUpdate({
          set: {
            p256dh: keys.p256dh,
            auth: keys.auth,
            lastSeenAt: new Date(),
          },
        });
    }
    logger.info("[Push] subscription stored", { userId: user.id, endpointHost: new URL(endpoint).host });
    return c.json({ ok: true });
  } catch (err) {
    logger.warn("[Push] subscribe failed", { error: err instanceof Error ? err.message : String(err) });
    return c.json({ error: "Failed to store subscription" }, 500);
  }
});

pushSubscriptionRoute.post("/unsubscribe", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const parsed = unsubscribeSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "Invalid payload" }, 400);
  }

  try {
    const db = getDb();
    // ✅ SECURITY FIX (cfskill audit run-3, U5-01): a LOGGED-IN caller can only
    // delete their OWN row on that endpoint — previously an exact-match delete
    // let any authenticated user kill another user's subscription by knowing
    // the endpoint URL. The anonymous capability-delete lane stays (documented
    // contract: pre-login device cleanup with no session).
    const caller = await resolveOptionalUser(c.req.raw);
    await db
      .delete(pushSubscriptions)
      .where(
        caller
          ? and(eq(pushSubscriptions.endpoint, parsed.data.endpoint), eq(pushSubscriptions.userId, caller.id))
          : eq(pushSubscriptions.endpoint, parsed.data.endpoint),
      );
    return c.json({ ok: true });
  } catch (err) {
    logger.warn("[Push] unsubscribe failed", { error: err instanceof Error ? err.message : String(err) });
    return c.json({ error: "Failed to remove subscription" }, 500);
  }
});

// POST /failure-report — the client hit a PERSISTENT push-registration refusal
// (e.g. Chrome's "AbortError: Registration failed - push service error": the
// device/network has no working push backend). The subscribe UI then shows the
// honest unavailable card; this endpoint turns that event into server-side
// visibility (how many users are affected, on which devices) WITHOUT storing
// anything. Authentication is optional — a session can expire before the
// report fires, and the signal is still worth its UA alone.
pushSubscriptionRoute.post("/failure-report", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const parsed = failureReportSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "Invalid payload" }, 400);
  }

  try {
    const user = await resolveOptionalUser(c.req.raw);
    logger.warn("[Push] client reported persistent subscribe refusal", {
      userId: user?.id ?? null,
      code: parsed.data.code,
      detail: parsed.data.detail ?? null,
      userAgent: (c.req.header("User-Agent") ?? "").slice(0, 200),
    });
  } catch {
    // Telemetry must never fail the client — treat as accepted regardless.
  }
  return c.json({ ok: true });
});
