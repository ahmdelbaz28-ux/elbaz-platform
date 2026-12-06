/**
 * Google OAuth Router
 *
 * Handles Google Sign-In using TWO flows:
 *   1. OAuth Redirect flow (primary): GET /api/google-auth/redirect → /callback
 *   2. GIS ID Token flow (fallback):  POST /api/google-auth  (body: { idToken })
 *
 * 🔧 ROOT CAUSE FIX (v2):
 *   - Always use a HARDCODED production redirect URI (env.GOOGLE_OAUTH_REDIRECT_URI).
 *     This avoids redirect_uri mismatches when users access via different domains
 *     (ahmedelbaz.qzz.io vs ahmdelbaz28-ahmdrtap.hf.space).
 *   - State cookie uses SameSite=Lax so it survives the Google OAuth redirect.
 *   - Detailed error logging + user-friendly redirect with localized error codes.
 */

import { randomUUID } from "node:crypto";
import { users } from "@db/schema";
import { eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
// ✅ ADMIN APPROVAL GATE (owner directive, 2026-11-24): Google sign-in is a
// session-issuance path — pending/rejected accounts get NO session here.
import { approvalGateVerdict, type GateUser, type ApprovalGateMode, notifyAdminsOfRegistration } from "./lib/approval.js";
import { getApprovalGateConfig } from "./lib/approval-gate-config";
import { getClientIpFromHono as getClientIp } from "./lib/client-ip";
import { serializeAuthCookie, serializeAuthFlagCookie, serializeIdentitySwitchCookie } from "./lib/cookies";
import { env } from "./lib/env";
import { createToken } from "./lib/jwt";
import { logger, maskEmail } from "./lib/logger";
import { checkRateLimit } from "./lib/rate-limiter";
import { getDb } from "./queries/connection";

const googleAuthRouter = new Hono();

// ─── Helper: determine the canonical redirect URI for Google OAuth ───
// We ALWAYS use the production URL to avoid redirect_uri mismatches.
// This URL must be registered in Google Cloud Console under:
//   APIs & Services → Credentials → OAuth 2 Client → Authorized redirect URIs
function getOAuthRedirectUri(): string {
  // 1. Explicit env override (highest priority)
  if (env.GOOGLE_OAUTH_REDIRECT_URI) {
    return env.GOOGLE_OAUTH_REDIRECT_URI;
  }
  // 2. Default: production URL
  return `${env.FRONTEND_URL}/api/google-auth/callback`;
}

// ─── Helper: set both auth cookies on a Hono response ───
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function setAuthCookies(c: any, token: string): void {
  const headers = c.req.raw.headers as Headers;
  const authCookie = serializeAuthCookie(headers, token);
  const flagCookie = serializeAuthFlagCookie(headers);
  // ✅ FIX: Use appendHeader to set multiple Set-Cookie headers
  // c.header() overwrites, but we need both cookies
  c.header("Set-Cookie", authCookie, { append: true });
  c.header("Set-Cookie", flagCookie, { append: true });
}

/**
 * Verify a Google ID token by fetching Google's public certs (JWKS).
 * Returns the decoded payload or throws.
 */
async function verifyGoogleToken(idToken: string, expectedNonce?: string): Promise<Record<string, unknown>> {
  // Step 1: Get Google's public keys
  const jwksResponse = await fetch("https://www.googleapis.com/oauth2/v3/certs", {
    signal: AbortSignal.timeout(5000),
  });
  if (!jwksResponse.ok) {
    throw new Error("Failed to fetch Google JWKS");
  }
  const jwks = await jwksResponse.json();

  // Step 2: Decode JWT header to get the key ID
  const parts = idToken.split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid token format");
  }
  const headerB64 = parts[0].replaceAll("-", "+").replaceAll("_", "/");
  const headerJson = JSON.parse(Buffer.from(headerB64, "base64").toString("utf-8"));
  const kid = headerJson.kid as string | undefined;

  // Step 3: Find the matching signing key
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const key = (jwks as any).keys?.find((k: Record<string, unknown>) => k.kid === kid);
  if (!key) {
    throw new Error(`No matching Google key found for kid: ${kid}`);
  }

  // Step 4: Verify the token signature using Node.js crypto
  const crypto = await import("node:crypto");
  const n = key.n as string;
  const e = key.e as string;
  const publicKey = crypto.createPublicKey({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    key: { kty: "RSA", n, e, alg: "RS256" } as any,
    format: "jwk",
  });

  const verify = crypto.createVerify("RSA-SHA256");
  verify.update(Buffer.from(`${parts[0]}.${parts[1]}`, "utf-8"));
  const signature = Buffer.from(parts[2].replaceAll("-", "+").replaceAll("_", "/"), "base64");

  if (!verify.verify(publicKey, signature)) {
    throw new Error("Token signature verification failed");
  }

  // Step 5: Decode and validate the payload
  const payloadB64 = parts[1].replaceAll("-", "+").replaceAll("_", "/");
  const payload = JSON.parse(Buffer.from(payloadB64, "base64").toString("utf-8")) as Record<string, unknown>;

  if (payload.iss !== "accounts.google.com" && payload.iss !== "https://accounts.google.com") {
    throw new Error(`Invalid token issuer: ${payload.iss}`);
  }
  if (payload.aud !== env.GOOGLE_CLIENT_ID) {
    throw new Error("Token audience mismatch");
  }
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || Date.now() / 1000 > payload.exp) {
    throw new Error("Token expired");
  }

  // ✅ SECURITY FIX (security-audit 2026-11-30, gis-nonce-binding): bind the
  // GIS credential to the browser session that requested it. The client
  // generates a CSPRNG nonce, passes it to google.accounts.id.initialize and
  // echoes it in the POST body; GIS embeds it as the `nonce` claim. A captured
  // ID token can then no longer be replayed from another session — it only
  // satisfies this check for the nonce its presenting session chose. The
  // redirect (authorization-code) path does NOT pass expectedNonce: its
  // id_token comes from Google's token endpoint over a server-to-server
  // single-use code exchange, so there is no browser-presented artifact to
  // replay.
  if (expectedNonce !== undefined) {
    if (!payload.nonce || typeof payload.nonce !== "string") {
      throw new Error("Token nonce missing");
    }
    if (payload.nonce !== expectedNonce) {
      throw new Error("Token nonce mismatch");
    }
  }

  return payload;
}

/**
 * Build a success response with auth cookies
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function successResponse(c: any, userData: Record<string, unknown>) {
  return c.json({ success: true, user: userData });
}

/**
 * Build a JSON error response (audit run-1 helper for the GIS flow).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function errorResponse(c: any, status: number, code: string, message: string) {
  return c.json({ success: false, code, error: message }, status);
}

googleAuthRouter.options("/", (c) => c.body(null, 204));

/**
 * GET /api/google-auth/redirect
 *
 * Redirects the user to Google's OAuth consent screen using the
 * Authorization Code flow (NOT GIS popup). This flow works on ANY
 * domain because it uses redirect URIs instead of JavaScript origins.
 *
 * After Google authenticates the user, it redirects to:
 *   /api/google-auth/callback?code=...&state=...
 */
googleAuthRouter.get("/redirect", (c) => {
  const clientId = env.GOOGLE_CLIENT_ID;
  // Note: `clientSecret` was previously read here but never used in this
  // handler — the /redirect route only builds the Google OAuth URL, the
  // secret is used in /callback. Removed (SonarCloud S1854).
  if (!clientId) {
    logger.error("Google OAuth: GOOGLE_CLIENT_ID not set");
    return c.redirect("/?google_error=not_configured");
  }

  // 🔧 FIX: Always use the canonical redirect URI (not derived from request headers).
  // This ensures Google sees the SAME redirect_uri on both /redirect and /callback,
  // avoiding "redirect_uri_mismatch" errors.
  const redirectUri = getOAuthRedirectUri();

  // State parameter for CSRF protection — must come from a CSPRNG, never
  // Math.random() (SonarCloud S2245). crypto.randomUUID() is available in
  // Node 19+ (we target Node 22, see Dockerfile).
  const state = randomUUID();

  // Store state in a short-lived cookie for verification.
  // SameSite=Lax is REQUIRED so the cookie is sent on the top-level GET redirect
  // back from Google. SameSite=Strict would block it.
  c.header("Set-Cookie", `google_oauth_state=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`);

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state: state,
    prompt: "select_account",
  });

  logger.info("Google OAuth redirect initiated", { redirectUri });
  return c.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

/**
 * Parse a cookie header string into a Map<string, string>.
 */
function parseCookieHeader(cookieHeader: string): Map<string, string> {
  const cookieMap = new Map<string, string>();
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = decodeURIComponent(trimmed.substring(0, eqIdx));
    const val = decodeURIComponent(trimmed.substring(eqIdx + 1));
    cookieMap.set(key, val);
  }
  return cookieMap;
}

/**
 * Sanitize a redirect target so it can only ever be a same-origin relative
 * path. Blocks absolute URLs, protocol-relative URLs (//host), backslashes
 * (\\host and /\/host tricks) and control characters — the standard fix for
 * SonarCloud S5146 (Open Redirect via unsanitized user input). Anything that
 * fails validation falls back to the safe root path.
 */
function safeInternalRedirect(target: string): string {
  if (!target || target.length > 2048) return "/";
  // Strip control characters (incl. CR/LF — header & redirect smuggling).
  // biome-ignore lint/suspicious/noControlCharactersInRegex: this regex IS the control-character stripper that prevents header/redirect smuggling
  const cleaned = target.replace(/[\x00-\x1F\x7F]/g, ""); // eslint-disable-line no-control-regex
  // Must start with exactly one "/" and must NOT start with "/" or "\" twice,
  // must not contain "://", must not be scheme-relative.
  if (!cleaned.startsWith("/") || cleaned.startsWith("//") || cleaned.startsWith("/\\")) return "/";
  if (cleaned.includes("://") || cleaned.includes("\\") || /[\s"'<>]/.test(cleaned)) return "/";
  return cleaned;
}

/**
 * Verify the OAuth state parameter against the cookie-stored value (CSRF protection).
 * Returns an error redirect string if validation fails, or null on success.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function verifyOAuthState(c: any, state: string): string | null {
  const cookieHeader = c.req.header("cookie") || "";
  const cookieMap = parseCookieHeader(cookieHeader);
  const storedState = cookieMap.get("google_oauth_state");
  if (!storedState || storedState !== state) {
    logger.warn("Google OAuth callback: state mismatch", {
      hasStoredState: !!storedState,
      stateMatch: storedState === state,
    });
    return "/?google_error=state_mismatch";
  }
  return null;
}

/**
 * Exchange the OAuth authorization code for Google tokens.
 * Returns either the tokens object or an error redirect string.
 */
async function exchangeCodeForTokens(
  code: string,
  state: string,
  redirectUri: string,
): Promise<{ id_token?: string; access_token?: string } | { error: true }> {
  const tokenResp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET || "",
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }),
    signal: AbortSignal.timeout(10000),
  });

  if (tokenResp.ok) {
    return await tokenResp.json() as { id_token?: string; access_token?: string };
  }

  const errBody = await tokenResp.text().catch(() => "");
  let googleError = "unknown";
  let googleErrorDesc = "";
  try {
    const errJson = JSON.parse(errBody);
    googleError = errJson.error || "unknown";
    googleErrorDesc = errJson.error_description || "";
  } catch {
    googleErrorDesc = errBody.substring(0, 200);
  }

  logger.error("Google OAuth: token exchange failed", {
    status: tokenResp.status,
    error: googleError,
    errorDescription: googleErrorDesc,
    redirectUri,
    codeLength: code.length,
    stateLength: state.length,
  });

  // ✅ SECURITY FIX (S5146): returns a taint-free `{ error: true }` marker —
  // the redirect target is built at the CALL SITE as a compile-time constant,
  // so no attacker-influenced value can ever flow into the Location header.
  // Google's error/error_description live ONLY in the server-side log above.
  return { error: true };
}

/**
 * Extract a unique username based on the Google email/local-part.
 * Appends a counter or random suffix if the username is already taken.
 */
async function ensureUniqueUsername(
  db: ReturnType<typeof getDb>,
  baseUsername: string,
): Promise<string> {
  let username = baseUsername;
  let counter = 1;
  while (counter <= 100) {
    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, username))
      .limit(1);
    if (existing.length === 0) break;
    username = baseUsername + counter;
    counter++;
  }
  if (counter > 100) {
    // Append a 6-char random suffix from a CSPRNG so generated usernames
    // are not predictable. Avoids Math.random() (SonarCloud S2245).
    username = `${baseUsername}_${randomUUID().split("-")[0]}`;
  }
  return username;
}

/**
 * GET /api/google-auth/callback
 *
 * Handles the redirect back from Google after the user consents.
 * Exchanges the authorization code for tokens, verifies the ID token,
 * creates/updates the user, sets auth cookies, and redirects to home.
 */
googleAuthRouter.get("/callback", async (c) => { // NOSONAR — complex function, refactoring would risk breaking critical behavior
  try {
    const code = c.req.query("code");
    const state = c.req.query("state");
    const error = c.req.query("error");

    // If Google returned an error (user denied, etc.)
    if (error) {
      logger.warn("Google OAuth callback: Google returned error", { error });
      // ✅ SECURITY FIX (S5146): the raw `error` query value is
      // attacker-controllable and used to be reflected into the redirect
      // target. It is now only used as a LOOKUP KEY into a compile-time
      // table — the redirect value itself is always a server-owned constant,
      // so no user input can end up in the Location header. Unknown codes
      // collapse to a generic enum; details stay in the server log above.
      const REDIRECT_BY_GOOGLE_ERROR: Record<string, string> = {
        access_denied: "/?google_error=access_denied",
        origin_mismatch: "/?google_error=origin_mismatch",
        redirect_uri_mismatch: "/?google_error=redirect_uri_mismatch",
      };
      const errorRedirectTarget: string =
        REDIRECT_BY_GOOGLE_ERROR[error] ?? "/?google_error=google_returned_error";
      // ✅ SECURITY FIX (audit run-1): consume the state cookie on EVERY exit
      // so a state value cannot be reused after an error round-trip.
      c.header("Set-Cookie", "google_oauth_state=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
      return c.redirect(errorRedirectTarget);
    }

    if (!code || !state) {
      logger.warn("Google OAuth callback: missing code or state", { hasCode: !!code, hasState: !!state });
      c.header("Set-Cookie", "google_oauth_state=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
      return c.redirect("/?google_error=missing_params");
    }

    // Verify state (CSRF protection)
    const stateError = verifyOAuthState(c, state);
    if (stateError) {
      c.header("Set-Cookie", "google_oauth_state=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
      return c.redirect(safeInternalRedirect(stateError));
    }

    // Clear the state cookie
    c.header("Set-Cookie", "google_oauth_state=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");

    // 🔧 FIX: Use the same canonical redirect URI that was used in /redirect
    const redirectUri = getOAuthRedirectUri();

    // Exchange authorization code for tokens
    const tokenResult = await exchangeCodeForTokens(code, state, redirectUri);
    if ("error" in tokenResult) {
      // Constant path — the exchange function logs the Google error details
      // server-side instead of reflecting them into the URL (S5146).
      return c.redirect("/?google_error=token_exchange_failed");
    }

    const tokens = tokenResult;
    if (!tokens.id_token) {
      logger.error("[GoogleAuth] No id_token in token response");
      return c.redirect("/?google_error=no_id_token");
    }

    // Verify the ID token (reuse existing verification logic)
    let googleUser: Record<string, unknown>;
    try {
      googleUser = await verifyGoogleToken(tokens.id_token);
    } catch (err) {
      logger.error("[GoogleAuth] Token verification failed", { error: (err as Error).message });
      return c.redirect("/?google_error=invalid_token");
    }

    const googleId = googleUser.sub as string;
    const googleEmail = ((googleUser.email as string) || "").trim().toLowerCase();
    const googleName = (googleUser.name as string) || "";
    const googlePicture = (googleUser.picture as string) || "";
    // ✅ SECURITY FIX (audit run-1): Google only guarantees the email claim
    // when email_verified is true. Linking an existing local account purely by
    // an unverified email claim would let an attacker-controlled Google account
    // take over that local account.
    const emailVerified = googleUser.email_verified === true;

    if (!googleId || !googleEmail) {
      return c.redirect("/?google_error=invalid_user_info");
    }

    const db = getDb();

    // Check if user exists by Google ID
    const existingByGoogle = await db.select().from(users).where(eq(users.googleId, googleId)).limit(1);

    let userId: number;
    let username: string;
    let userRole: string;
    // ✅ SECURITY FIX (audit run-1): issue sessions with the user's CURRENT
    // tokenVersion (was hardcoded 0 — every user with ≥1 local login got a
    // cookie that failed the DB tokenVersion check, breaking Google login).
    let tokenVersionForSession = 0;
    // ✅ ADMIN APPROVAL GATE: the status travels with the branch so the gate
    // below can fail-closed BEFORE any session is minted.
    let approvalStatusForGate: string | null = null;
    let newlyCreated = false;
    // Note: `userName`, `userEmail`, `userAvatar` were previously declared
    // and assigned in each branch below but never read after the if/else —
    // SonarCloud S1854 (dead stores). Removed; only `userId`, `username`,
    // `userRole` are actually consumed by createToken() below.

    if (existingByGoogle.length > 0) {
      const user = existingByGoogle[0];
      await db.update(users).set({ lastSignInAt: new Date(), ...(googlePicture && { avatar: googlePicture }) }).where(eq(users.id, user.id));
      userId = user.id;
      username = user.username;
      userRole = user.role;
      tokenVersionForSession = user.tokenVersion;
      approvalStatusForGate = user.approvalStatus;
    } else {
      // Check by email
      const existingByEmail = googleEmail ? await db.select().from(users).where(eq(users.email, googleEmail)).limit(1) : [];

      if (existingByEmail.length > 0 && emailVerified) {
        const user = existingByEmail[0];
        // ✅ SECURITY FIX (audit run-3, google-link-email-provenance): Google's
        // email_verified claim proves the CALLER controls the address — it says
        // NOTHING about who created the local row. A self-registered row with
        // the victim's email that was admin-approved (provenance 'approval')
        // would otherwise silently merge the victim's Google identity into an
        // attacker-controlled account. Link ONLY rows whose email was verified
        // by a DELIVERED code/link (or legacy rows backfilled 'delivered').
        if (user.emailVerificationSource !== "delivered") {
          logger.warn("[GoogleAuth/OAuth] Refused to link: local row email provenance is not delivered", {
            googleEmail: maskEmail(googleEmail),
            provenance: user.emailVerificationSource ?? "unknown",
          });
          return c.redirect("/?google_error=email_not_confirmed");
        }
        await db.update(users).set({ googleId: googleId, lastSignInAt: new Date(), ...(googlePicture && !user.avatar && { avatar: googlePicture }) }).where(eq(users.id, user.id));
        userId = user.id;
        username = user.username;
        userRole = user.role;
        tokenVersionForSession = user.tokenVersion;
        approvalStatusForGate = user.approvalStatus;
      } else if (existingByEmail.length > 0) {
        // ✅ SECURITY FIX (audit run-1): an unverified Google email matching an
        // existing local account must NOT link or sign in — fail closed.
        logger.warn("[GoogleAuth/OAuth] Refused to link existing account: email_verified=false", { googleEmail: maskEmail(googleEmail) });
        return c.redirect("/?google_error=email_not_verified");
      } else {
        // Create new user
        let baseUsername = googleEmail.split("@")[0].replaceAll(/\W/g, "_").toLowerCase();
        if (baseUsername.length < 3) baseUsername = `user_${googleId.slice(0, 6)}`;

        const newUsername = await ensureUniqueUsername(db, baseUsername);

        // ✅ OWNER SWITCH (2026-12-01): gate OFF → the Google sign-up approves
        // itself (decidedAt stamped) and the session below is issued directly;
        // gate ON (default) → same pending queue as before.
        const gateCfg = await getApprovalGateConfig();
        const initialApprovalFields = gateCfg.enabled
          ? { approvalStatus: "pending" as const }
          : { approvalStatus: "approved" as const, approvalDecidedAt: new Date() };

        const insertResult = await db.insert(users).values({
          username: newUsername,
          passwordHash: null,
          googleId: googleId,
          name: googleName || newUsername,
          email: googleEmail,
          avatar: googlePicture || null,
          // ✅ ADMIN APPROVAL GATE: Google OAuth sign-ups join the same queue.
          // ✅ OWNER SWITCH: the pending/approved pair is driven by the LIVE
          // gate mode (see initialApprovalFields above).
          ...initialApprovalFields,
        });

        const resultArr = Array.isArray(insertResult) ? insertResult : [insertResult];
        userId = Number(resultArr[0]?.insertId);
        username = newUsername;
        userRole = "user";
        approvalStatusForGate = gateCfg.enabled ? "pending" : "approved";
        newlyCreated = true;
        logger.info(gateCfg.enabled ? "[GoogleAuth/OAuth] new user created (pending approval)" : "[GoogleAuth/OAuth] new user created (gate open — approved directly)", { userId, username, email: maskEmail(googleEmail) });
        // Owner alert (in-app stream + email with signed action links) —
        // best-effort, never blocks the redirect below.
        // ✅ OWNER SWITCH: no "join request" alert while the gate is OFF —
        // there is nothing pending to approve.
        if (gateCfg.enabled) {
          void notifyAdminsOfRegistration({
            userId,
            username,
            name: googleName || username,
            email: googleEmail,
            frontendUrl: env.FRONTEND_URL,
          }).catch((notifyErr) => {
            logger.warn("[GoogleAuth/OAuth] admin approval notification failed (best-effort)", {
              userId,
              error: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
            });
          });
        }
      }
    }

    // ✅ ADMIN APPROVAL GATE (owner directive, 2026-11-24): the OAuth callback
    // is a session-issuance path — pending/rejected accounts are redirected
    // back with a marker the login page renders as the respectful "under
    // review" / "rejected" panel. No token, no cookies are issued.
    // ✅ OWNER SWITCH: the verdict runs in the LIVE mode — gate OFF releases
    // pending accounts (never rejected ones); fails closed to gate ON.
    const oauthGateMode: ApprovalGateMode = (await getApprovalGateConfig()).enabled ? "approval_required" : "open";
    const gate = approvalGateVerdict({ id: userId, username, role: userRole, approvalStatus: approvalStatusForGate }, oauthGateMode);
    if (!gate.allowed) {
      logger.warn("[GoogleAuth/OAuth] Sign-in refused by approval gate", { userId, gate: gate.gate });
      // FIX (owner review 2026-11-24): the marker must land on /login — only
      // Login.tsx reads `?approval=` (lazy first-paint initializer). The bare
      // root route renders the public landing page and silently swallowed the
      // marker: a Google sign-up that needed approval got NO confirmation at
      // all that their request was received.
      return c.redirect(`/login?approval=${gate.gate}`);
    }

    // ✅ SECURITY FIX (audit run-1, google-oauth-login-skips-totp): fail closed
    // for 2FA-enrolled accounts — no session without the second factor.
    if (!newlyCreated && (await totpEnrolledFor(userId))) {
      logger.warn("[GoogleAuth/OAuth] Sign-in refused: TOTP enrolled (use password login)", { userId });
      return c.redirect("/?google_error=totp_required");
    }

    // Create JWT + set cookies
    const token = await createToken({ userId, username, role: userRole, tokenVersion: tokenVersionForSession });
    setAuthCookies(c, token);

    logger.info(`[GoogleAuth/OAuth] User signed in: ${username} (id=${userId})`);

    // ✅ SECURITY FIX (audit run-2, auth.google-login.query-cache-purge-missing):
    // this 302 completes a FULL-PAGE identity flip — the only live Google
    // sign-in path. Without a marker, the fresh SPA boot rehydrated the
    // PREVIOUS account's persisted tRPC cache (ELBAZ_QUERY_CACHE, 24h maxAge)
    // into the new identity's session before any purge could run (the 4 SPA
    // completion purges sit on paths this redirect never hits). A short-lived
    // non-HttpOnly marker cookie lets main.tsx purge the persisted cache
    // pre-render, then consume the marker. A query-param marker was rejected:
    // it persists in history/Referer chains.
    c.header("Set-Cookie", serializeIdentitySwitchCookie(c.req.raw.headers as Headers), { append: true });

    // Redirect to home page — cookies are set, user is logged in
    return c.redirect("/");
  } catch (err) {
    logger.error("[GoogleAuth/OAuth] Callback error", { error: err instanceof Error ? err.message : String(err) });
    return c.redirect("/?google_error=callback_error");
  }
});


/**
 * ✅ SECURITY FIX (audit run-1, google-oauth-login-skips-totp): the enrolled
 * TOTP factor was enforced only on the password path — both Google flows
 * minted full sessions without any second-factor check. Fail closed here:
 * a 2FA-enrolled user must sign in with the password path (which verifies
 * TOTP/backup codes) until a full OAuth+TOTP challenge flow exists.
 */
class TotpRequiredError extends Error {}

/** Thrown by issueSessionForUser when the approval gate blocks the account. */
class ApprovalGateError extends Error {
  gate: "pending" | "rejected";
  constructor(gate: "pending" | "rejected") {
    super(gate);
    this.gate = gate;
  }
}

async function totpEnrolledFor(userId: number): Promise<boolean> {
  const db = getDb();
  const [row] = await db
    .select({ totpEnabled: users.totpEnabled })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.totpEnabled === true;
}

// ─── Helper: build a public user response object from a user record ───
function buildUserResponseData(user: { id: number; username: string; name: string | null; email: string | null; role: string; avatar: string | null }) {
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    email: user.email,
    role: user.role,
    avatar: user.avatar,
  };
}

// ─── Helper: issue a JWT + set auth cookies for an existing user record ───
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function issueSessionForUser(c: any, user: { id: number; username: string; role: string; tokenVersion: number; approvalStatus?: string | null }, logLabel: string): Promise<string> {
  // ✅ ADMIN APPROVAL GATE (owner directive, 2026-11-24): Google sign-in can
  // never become the side door around the owner's approval. Fail-closed.
  // ✅ OWNER SWITCH: verdict runs in the LIVE gate mode — gate OFF releases
  // pending accounts; rejected accounts stay blocked in every mode.
  const gateMode: ApprovalGateMode = (await getApprovalGateConfig()).enabled ? "approval_required" : "open";
  const gate = approvalGateVerdict(user as GateUser, gateMode);
  if (!gate.allowed) {
    logger.warn("[GoogleAuth] Sign-in refused by approval gate", { userId: user.id, gate: gate.gate });
    throw new ApprovalGateError(gate.gate);
  }
  // ✅ SECURITY FIX (audit run-1, google-oauth-login-skips-totp): fail closed
  // for 2FA-enrolled accounts on the GIS flow too.
  if (await totpEnrolledFor(user.id)) {
    logger.warn("[GoogleAuth/GIS] Sign-in refused: TOTP enrolled (use password login)", { userId: user.id });
    throw new TotpRequiredError();
  }
  const token = await createToken({
    userId: user.id,
    username: user.username,
    role: user.role,
    tokenVersion: user.tokenVersion,
  });
  setAuthCookies(c, token);
  logger.info(logLabel, { userId: user.id, username: user.username });
  return token;
}

/**
 * POST /api/google-auth
 *
 * Body: { idToken: string }
 * Response: { success: true, user: { id, username, name, email, role } }
 */
type UserRow = typeof users.$inferSelect;
type AppDb = ReturnType<typeof getDb>;

/**
 * Map a session-issuance gate refusal (TOTP enrollment / approval gate) to its
 * client-facing response, or null when the error is not a gate error (caller
 * rethrows to the outer handler).
 */
function gateErrorResponse(c: Context, err: unknown): Response | null {
  if (err instanceof TotpRequiredError) {
    return c.json({ success: false, error: "totp_required", message: "هذا الحساب مفعّل فيه التحقق بخطوتين — استخدم تسجيل الدخول بكلمة المرور" }, 403);
  }
  if (err instanceof ApprovalGateError) {
    return c.json({ success: false, error: err.gate === "pending" ? "approval_pending" : "approval_rejected" }, 403);
  }
  return null;
}

/** Issue the session for a Google-auth user and build the success response;
 *  gate refusals map to their client responses, everything else rethrows. */
async function issueSessionResponse(c: Context, user: UserRow, logLabel: string): Promise<Response> {
  try {
    await issueSessionForUser(c, user, logLabel);
  } catch (err) {
    const gate = gateErrorResponse(c, err);
    if (gate) return gate;
    throw err;
  }
  return successResponse(c, buildUserResponseData(user));
}

/** Step 2 — link an existing local account to this Google id. Requires a
 *  Google-attested (email_verified) address AND a local row whose email was
 *  confirmed via a delivered verification mail. Returns the Response to send,
 *  or null when no local account matches (caller continues to creation). */
async function tryLinkByEmail(
  c: Context,
  db: AppDb,
  googleId: string,
  googleEmail: string,
  googlePicture: string,
  emailVerified: boolean,
): Promise<Response | null> {
  if (!emailVerified) {
    // ✅ SECURITY FIX (audit run-1): require email_verified before linking —
    // an unverified email claim is not proof of ownership of the account.
    logger.warn("[GoogleAuth/GIS] Refused to link existing account: email_verified=false", { googleEmail: maskEmail(googleEmail) });
    return errorResponse(c, 403, "EMAIL_NOT_VERIFIED", "Google email is not verified — cannot link this account.");
  }
  const existingByEmail = await db
    .select()
    .from(users)
    .where(eq(users.email, googleEmail))
    .limit(1);

  if (existingByEmail.length === 0) return null;

  const user = existingByEmail[0];
  // ✅ SECURITY FIX (audit run-3, google-link-email-provenance): same
  // delivered-provenance requirement as the OAuth callback branch.
  if (user.emailVerificationSource !== "delivered") {
    logger.warn("[GoogleAuth/GIS] Refused to link: local row email provenance is not delivered", {
      googleEmail: maskEmail(googleEmail),
      provenance: user.emailVerificationSource ?? "unknown",
    });
    return errorResponse(c, 403, "EMAIL_NOT_CONFIRMED", "هذا البريد غير مؤكَّد عبر رسالة تحقق — أكمل التحقق من البريد أولاً أو استخدم تسجيل الدخول بكلمة المرور.");
  }
  await db
    .update(users)
    .set({
      googleId: googleId,
      lastSignInAt: new Date(),
      ...(googlePicture && !user.avatar && { avatar: googlePicture }),
    })
    .where(eq(users.id, user.id));
  return issueSessionResponse(c, user, "Google auth — linked to existing account");
}

/** Step 3 — create the account from the Google profile and alert the owner
 *  best-effort (only while the gate is ON). NO session is issued here for a
 *  pending account — the GIS response mirrors the local-register contract
 *  (the client renders the respectful "under review" panel).
 *  ✅ OWNER SWITCH (2026-12-01): with the gate OFF the account is created
 *  APPROVED, and the caller proceeds to issue its session immediately —
 *  the response below only reports "pending" while the gate is ON. */
async function createPendingGoogleUser(
  c: Context,
  db: AppDb,
  profile: { googleId: string; googleEmail: string; googleName: string; googlePicture: string },
): Promise<Response> {
  let baseUsername = profile.googleEmail.split("@")[0].replaceAll(/\W/g, "_").toLowerCase();
  if (baseUsername.length < 3) baseUsername = `user_${profile.googleId.slice(0, 6)}`;

  const username = await ensureUniqueUsername(db, baseUsername);

  // ✅ OWNER SWITCH (2026-12-01): gate OFF → the sign-up approves itself
  // (decidedAt stamped); gate ON (default) → the same approval queue.
  const gateCfg = await getApprovalGateConfig();
  const initialApprovalFields = gateCfg.enabled
    ? { approvalStatus: "pending" as const }
    : { approvalStatus: "approved" as const, approvalDecidedAt: new Date() };

  const insertResult = await db.insert(users).values({
    username: username,
    passwordHash: null,
    googleId: profile.googleId,
    name: profile.googleName || username,
    email: profile.googleEmail,
    avatar: profile.googlePicture || null,
    // ✅ ADMIN APPROVAL GATE: Google sign-ups join the same approval queue.
    // ✅ OWNER SWITCH: pending/approved pair driven by the LIVE gate mode.
    ...initialApprovalFields,
  });

  const resultArr = Array.isArray(insertResult) ? insertResult : [insertResult];
  const userId = Number(resultArr[0]?.insertId);

  if (!userId || userId === 0 || !Number.isFinite(userId)) {
    logger.error("Google auth — insert succeeded but insertId invalid");
    return c.json({ success: false, error: "Account creation failed" }, 500);
  }

  logger.info(gateCfg.enabled ? "Google auth — new user created (pending approval)" : "Google auth — new user created (gate open — approved directly)", { userId, username, email: maskEmail(profile.googleEmail) });
  // ✅ OWNER SWITCH: no "join request" alert while the gate is OFF.
  if (gateCfg.enabled) {
    void notifyAdminsOfRegistration({
      userId,
      username,
      name: profile.googleName || username,
      email: profile.googleEmail,
      frontendUrl: env.FRONTEND_URL,
    }).catch((notifyErr) => {
      logger.warn("[GoogleAuth] admin approval notification failed (best-effort)", {
        userId,
        error: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
      });
    });
  }

  // ✅ OWNER SWITCH: while the gate is OFF the account is already approved —
  // issue its session through the SAME pipeline as every other Google
  // sign-in (gate verdict passes: approved) instead of stopping at a
  // "pending" response that would be a lie.
  if (!gateCfg.enabled) {
    const [row] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!row) {
      logger.error("Google auth — gate-open row re-read failed right after insert", { userId });
      return c.json({ success: false, error: "Account creation failed" }, 500);
    }
    return issueSessionResponse(c, row, "Google auth — gate open, direct session");
  }
  return c.json({ success: false, pendingApproval: true, error: "approval_pending" }, 403);
}

googleAuthRouter.post("/", async (c) => {
  try {
    const ip = getClientIp(c);
    try {
      await checkRateLimit(ip, "login");
    } catch (err) {
      // Rate limit exceeded — surface a 429 without leaking internal details.
      // Logged for ops visibility; user-facing message stays generic. — SonarCloud S2486
      logger.warn("Rate limit exceeded on google-auth login attempt", { ip, error: String(err) });
      return c.json({ success: false, error: "Too many requests. Please try again later." }, 429);
    }

    const body = await c.req.json<{ idToken: string; nonce?: string }>();

    if (!body.idToken || typeof body.idToken !== "string") {
      return c.json({ success: false, error: "ID token is required" }, 400);
    }

    // ✅ SECURITY FIX (security-audit 2026-11-30, gis-nonce-binding): the GIS
    // lane REQUIRES the per-session nonce. The web client (Login/Register)
    // always sends it; a request without one is a stale cached bundle — a
    // clear 400 makes the client refresh instead of silently dropping the
    // replay binding.
    if (!body.nonce || typeof body.nonce !== "string") {
      return c.json({ success: false, error: "ID token nonce is required" }, 400);
    }

    // Verify the Google ID token
    let googleUser: Record<string, unknown>;
    try {
      googleUser = await verifyGoogleToken(body.idToken, body.nonce);
    } catch (err) {
      logger.error("Google auth token verification failed", { error: (err as Error).message, ip });
      return c.json({ success: false, error: "Invalid Google ID token" }, 401);
    }

    const googleId = googleUser.sub as string;
    const googleEmail = ((googleUser.email as string) || "").trim().toLowerCase();
    const googleName = (googleUser.name as string) || "";
    const googlePicture = (googleUser.picture as string) || "";
    // ✅ SECURITY FIX (audit run-1): require Google to attest the email before
    // any account linking in the GIS flow.
    const emailVerified = googleUser.email_verified === true;

    if (!googleId || !googleEmail) {
      return c.json({ success: false, error: "Invalid Google token: missing user info" }, 400);
    }

    const db = getDb();

    // ── Step 1: Check if a user with this Google ID already exists ──
    const existingByGoogle = await db
      .select()
      .from(users)
      .where(eq(users.googleId, googleId))
      .limit(1);

    if (existingByGoogle.length > 0) {
      const user = existingByGoogle[0];
      await db
        .update(users)
        .set({
          lastSignInAt: new Date(),
          ...(googlePicture && { avatar: googlePicture }),
        })
        .where(eq(users.id, user.id));
      return issueSessionResponse(c, user, "Google auth — existing user sign-in");
    }

    // ── Step 2: Check if a user with this email exists (link accounts) ──
    if (googleEmail) {
      const linked = await tryLinkByEmail(c, db, googleId, googleEmail, googlePicture, emailVerified);
      if (linked) return linked;
    }

    // ── Step 3: Create a new user from Google ──
    return createPendingGoogleUser(c, db, { googleId, googleEmail, googleName, googlePicture });
  } catch (err) {
    logger.error("Google auth — unexpected error", { error: String(err) });
    return c.json({ success: false, error: "Internal server error" }, 500);
  }
});

export { googleAuthRouter };
