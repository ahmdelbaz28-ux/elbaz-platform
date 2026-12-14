/**
 * COVERAGE SUITE — api/google-auth-router.ts (Task 4-a wave A).
 *
 * Executes the Hono routes (OPTIONS /, GET /redirect, GET /callback,
 * POST /) with REAL RSA-signed Google ID tokens: the suite mints a keypair,
 * signs JWTs, and serves the matching JWKS through the mocked fetch — so
 * the token verification path (kid lookup, RSA-SHA256 signature verify,
 * iss/aud/exp/nonce checks) runs for real. Everything else (db, env, jwt,
 * cookies, approval gate) is mocked per the established router-test pattern.
 *
 * Pins: the OAuth redirect + state cookie contract, every callback error
 * redirect, the approval-gate session-issuance refusals, TOTP fail-closed,
 * email-provenance linking rules, and the GIS (POST) flow end-to-end.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSign, generateKeyPairSync } from "node:crypto";

// ── Hoisted shared state ──
const gateState = vi.hoisted(() => ({ enabled: true }));
const envMock = vi.hoisted(() => ({
  FRONTEND_URL: "https://app.test",
  GOOGLE_CLIENT_ID: "test-google-client-id.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "",
  GOOGLE_OAUTH_REDIRECT_URI: "",
}));
const state = vi.hoisted(() => ({
  selectQueue: [] as Array<Array<Record<string, unknown>>>,
  selectCalls: 0,
  updates: [] as Array<Record<string, unknown>>,
  inserts: [] as Array<{ table: unknown; values: unknown }>,
  insertId: 55,
}));

const createTokenSpy = vi.hoisted(() =>
  vi.fn(async (payload: { userId: number; username: string; role: string; tokenVersion: number }) => `jwt:${payload.userId}:${payload.tokenVersion}`),
);
const serializeAuthCookieSpy = vi.hoisted(() =>
  vi.fn((_headers: Headers, token: string) => `elbaz_auth=${token}`),
);
const serializeAuthFlagCookieSpy = vi.hoisted(() =>
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
  vi.fn((_headers: Headers) => `elbaz_auth_flag=1`),
);
const serializeIdentitySwitchCookieSpy = vi.hoisted(() =>
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
  vi.fn((_headers: Headers) => `elbaz_identity_switch=1`),
);
const checkRateLimitSpy = vi.hoisted(() => vi.fn(async () => undefined));
const notifyAdminsOfRegistrationSpy = vi.hoisted(() => vi.fn(async () => undefined));
const logWarnSpy = vi.hoisted(() => vi.fn());
const logErrorSpy = vi.hoisted(() => vi.fn());

// Mirrors the real approvalGateVerdict contract (unit-tested in lib/approval.test.ts).
const verdictMock = vi.hoisted(
  () =>
    (user: { role: string; approvalStatus?: string | null }, mode: string): { allowed: boolean; gate?: "pending" | "rejected" } => {
      if (user.role === "admin") return { allowed: true };
      if (user.approvalStatus === "rejected") return { allowed: false, gate: "rejected" };
      if (user.approvalStatus === "approved") return { allowed: true };
      if (mode === "open") return { allowed: true };
      return { allowed: false, gate: "pending" };
    },
);

vi.mock("./lib/approval.js", () => ({
  approvalGateVerdict: verdictMock,
  notifyAdminsOfRegistration: notifyAdminsOfRegistrationSpy,
}));

vi.mock("./lib/approval-gate-config", () => ({ getApprovalGateConfig: async () => ({ enabled: gateState.enabled }) }));

vi.mock("./lib/client-ip", () => ({ getClientIpFromHono: () => "203.0.113.9" }));

vi.mock("./lib/cookies", () => ({
  serializeAuthCookie: serializeAuthCookieSpy,
  serializeAuthFlagCookie: serializeAuthFlagCookieSpy,
  serializeIdentitySwitchCookie: serializeIdentitySwitchCookieSpy,
}));

vi.mock("./lib/env", () => ({ env: envMock }));

vi.mock("./lib/jwt", () => ({ createToken: createTokenSpy }));

vi.mock("./lib/logger", () => ({
  logger: { info: vi.fn(), warn: logWarnSpy, error: logErrorSpy },
  maskEmail: (email: string | null | undefined) => (email ? `${email[0]}***@${email.split("@")[1] ?? "?"}` : "(no-email)"),
}));

vi.mock("./lib/rate-limiter", () => ({ checkRateLimit: checkRateLimitSpy }));

// ── Fake Drizzle db (queue-based selects, recording updates/inserts) ──
vi.mock("./queries/connection", () => {
  const mkThenable = (resolveWith: () => unknown) => {
    const self: {
      from: () => unknown;
      where: () => unknown;
      limit: () => unknown;
      orderBy: () => unknown;
      set: (v: Record<string, unknown>) => unknown;
      values: (v: unknown) => unknown;
      then: (res?: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => unknown;
      catch: (rej: (e: unknown) => unknown) => unknown;
    } = {} as never;
    self.from = () => self;
    self.where = () => self;
    self.limit = () => self;
    self.orderBy = () => self;
    self.set = (v: Record<string, unknown>) => {
      state.updates.push(v);
      return self;
    };
    self.values = (v: unknown) => {
      state.inserts.push({ values: v } as unknown as { table: unknown; values: unknown });
      return self;
    };
    self.then = (res?: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve().then(resolveWith).then(res, rej);
    self.catch = (rej: (e: unknown) => unknown) => Promise.resolve().then(resolveWith).catch(rej);
    return self;
  };
  const shiftSelect = () => {
    state.selectCalls++;
    const next = state.selectQueue.shift();
    if (next instanceof Error) throw next; // poison pill for db-failure tests
    return next ?? [];
  };
  const db = {
    select: () => mkThenable(shiftSelect),
    update: () => mkThenable(() => [{ affectedRows: 1 }]),
    insert: (table: unknown) => {
      const t = mkThenable(() => [{ insertId: state.insertId }]);
      (t as { values: (v: unknown) => unknown }).values = (v: unknown) => {
        state.inserts.push({ table, values: v });
        return t;
      };
      return t;
    },
    delete: () => mkThenable(() => [{ affectedRows: 1 }]),
    execute: async () => [{ affectedRows: 1 }],
  };
  return { getDb: () => db, db, pool: { pool: {} }, withTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db) };
});

import { googleAuthRouter } from "./google-auth-router";

// ── Real RSA signing for Google ID tokens ──
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PUBLIC_JWK = publicKey.export({ format: "jwk" }) as { kty: string; n: string; e: string };
const JWKS_KEYS = [{ kid: "test-kid", alg: "RS256", kty: "RSA", n: PUBLIC_JWK.n, e: PUBLIC_JWK.e }];
const { privateKey: otherPrivateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

const b64url = (input: string | Buffer): string =>
  Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A Google-shaped ID token signed with the test RSA key (default claims all valid). */
function makeGoogleIdToken(overrides: Record<string, unknown> = {}, signWith = privateKey): string {
  const header = { alg: "RS256", kid: "test-kid", typ: "JWT" };
  const payload = {
    iss: "https://accounts.google.com",
    aud: envMock.GOOGLE_CLIENT_ID,
    sub: "google-sub-1234567890",
    email: "guser@example.com",
    email_verified: true,
    name: "Google User",
    picture: "https://lh3.googleusercontent.com/a.jpg",
    exp: Math.floor(Date.now() / 1000) + 600,
    nonce: "valid-nonce",
    ...overrides,
  };
  const head = b64url(JSON.stringify(header));
  const body = b64url(JSON.stringify(payload));
  const signer = createSign("RSA-SHA256");
  signer.update(Buffer.from(`${head}.${body}`, "utf-8"));
  const signature = signer.sign(signWith);
  return `${head}.${body}.${b64url(signature)}`;
}

function jsonRes(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  };
}

const fetchMock = vi.fn();

const DEFAULT_USER = {
  id: 3,
  username: "linkeduser",
  name: "Linked User",
  email: "guser@example.com",
  role: "user",
  tokenVersion: 2,
  approvalStatus: "approved",
  totpEnabled: false,
  avatar: null as string | null,
};

/** default fetch: Google JWKS answers; everything else is an unexpected call. */
function installDefaultFetch(): void {
  fetchMock.mockReset().mockImplementation(async (input: unknown) => {
    const url = typeof input === "string" ? input : String((input as { url?: string })?.url ?? input);
    if (url.includes("googleapis.com/oauth2/v3/certs")) return jsonRes(200, { keys: JWKS_KEYS });
    throw new Error(`unexpected fetch in test: ${url}`);
  });
}

const post = (body: unknown, headers: Record<string, string> = {}) =>
  googleAuthRouter.request("/", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const getLocation = (res: Response): string => res.headers.get("location") ?? "";

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock); // NEVER let the router hit the real Google endpoints
  gateState.enabled = true;
  state.selectQueue = [];
  state.selectCalls = 0;
  state.updates = [];
  state.inserts = [];
  state.insertId = 55;
  envMock.FRONTEND_URL = "https://app.test";
  envMock.GOOGLE_CLIENT_ID = "test-google-client-id.apps.googleusercontent.com";
  envMock.GOOGLE_CLIENT_SECRET = "";
  envMock.GOOGLE_OAUTH_REDIRECT_URI = "";
  createTokenSpy.mockReset().mockImplementation(async (payload: { userId: number; tokenVersion: number }) => `jwt:${payload.userId}:${payload.tokenVersion}`);
  serializeAuthCookieSpy.mockReset().mockImplementation((_headers: Headers, token: string) => `elbaz_auth=${token}`);
  serializeAuthFlagCookieSpy.mockReset().mockImplementation(() => "elbaz_auth_flag=1");
  serializeIdentitySwitchCookieSpy.mockReset().mockImplementation(() => "elbaz_identity_switch=1");
  checkRateLimitSpy.mockReset().mockResolvedValue(undefined);
  notifyAdminsOfRegistrationSpy.mockReset().mockResolvedValue(undefined);
  logWarnSpy.mockReset();
  logErrorSpy.mockReset();
  installDefaultFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("google-auth-router.coverage — misc routes", () => {
  it("OPTIONS / answers 204 (CORS preflight)", async () => {
    const res = await googleAuthRouter.request("/", { method: "OPTIONS" });
    expect(res.status).toBe(204);
  });

  it("GET /redirect sends the user to Google's consent screen with the state cookie", async () => {
    const res = await getRedirect();
    expect(res.status).toBe(302);
    const target = new URL(getLocation(res));
    expect(target.origin + target.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(target.searchParams.get("client_id")).toBe(envMock.GOOGLE_CLIENT_ID);
    expect(target.searchParams.get("redirect_uri")).toBe("https://app.test/api/google-auth/callback");
    expect(target.searchParams.get("response_type")).toBe("code");
    expect(target.searchParams.get("scope")).toBe("openid email profile");
    expect(target.searchParams.get("prompt")).toBe("select_account");
    const stateParam = target.searchParams.get("state");
    expect(stateParam).toMatch(/[0-9a-f-]{36}/); // CSPRNG uuid, not Math.random
    const stateCookie = res.headers.getSetCookie().find((c) => c.startsWith("google_oauth_state="));
    expect(stateCookie).toContain(`google_oauth_state=${stateParam}`);
    expect(stateCookie).toContain("SameSite=Lax");
    expect(stateCookie).toContain("Max-Age=600");
  });

  it("GET /redirect honors the canonical GOOGLE_OAUTH_REDIRECT_URI override", async () => {
    envMock.GOOGLE_OAUTH_REDIRECT_URI = "https://prod.example.com/api/google-auth/callback";
    const res = await getRedirect();
    expect(new URL(getLocation(res)).searchParams.get("redirect_uri")).toBe("https://prod.example.com/api/google-auth/callback");
  });

  it("GET /redirect without a client id bounces home with not_configured", async () => {
    envMock.GOOGLE_CLIENT_ID = "";
    const res = await getRedirect();
    expect(res.status).toBe(302);
    expect(getLocation(res)).toBe("/?google_error=not_configured");
    expect(logErrorSpy).toHaveBeenCalledWith("Google OAuth: GOOGLE_CLIENT_ID not set");
  });
});

function getRedirect(): Promise<Response> {
  return googleAuthRouter.request("/redirect", { method: "GET" }) as unknown as Promise<Response>;
}

describe("google-auth-router.coverage — GET /callback error ladder", () => {
  const callback = (query: string, cookie?: string) =>
    googleAuthRouter.request(`/callback${query}`, { method: "GET", headers: cookie ? { cookie } : {} });

  it("Google-returned error is mapped through the compile-time table (never reflected raw)", async () => {
    const res = await callback("?error=access_denied&state=s1");
    expect(res.status).toBe(302);
    expect(getLocation(res)).toBe("/?google_error=access_denied");
    expect(res.headers.getSetCookie().some((c) => c.includes("google_oauth_state=;") && c.includes("Max-Age=0"))).toBe(true);
  });

  it("an UNKNOWN Google error collapses to the generic enum", async () => {
    const res = await callback("?error=weird_attacker_controlled_value&state=s1");
    expect(getLocation(res)).toBe("/?google_error=google_returned_error");
  });

  it("missing code or state → missing_params", async () => {
    expect(getLocation(await callback("?state=s1"))).toBe("/?google_error=missing_params");
    expect(getLocation(await callback("?code=c1"))).toBe("/?google_error=missing_params");
  });

  it("a state that does not match the cookie → state_mismatch (CSRF)", async () => {
    const res = await callback("?code=c1&state=evil", "google_oauth_state=expected");
    expect(res.status).toBe(302);
    expect(getLocation(res)).toBe("/?google_error=state_mismatch");
    expect(logWarnSpy).toHaveBeenCalledWith("Google OAuth callback: state mismatch", { hasStoredState: true, stateMatch: false });
  });

  it("a failing token exchange (Google 400) → token_exchange_failed with details only in logs", async () => {
    fetchMock.mockImplementationOnce(async (input: unknown) => {
      if (String(input).includes("oauth2.googleapis.com/token")) return jsonRes(400, { error: "invalid_grant", error_description: "code expired" });
      return jsonRes(200, { keys: JWKS_KEYS });
    });
    const res = await callback("?code=c1&state=s1", "google_oauth_state=s1");
    expect(getLocation(res)).toBe("/?google_error=token_exchange_failed");
    expect(logErrorSpy).toHaveBeenCalledWith(
      "Google OAuth: token exchange failed",
      expect.objectContaining({ status: 400, error: "invalid_grant", errorDescription: "code expired" }),
    );
  });

  it("a token response WITHOUT id_token → no_id_token", async () => {
    fetchMock.mockImplementationOnce(async () => jsonRes(200, { access_token: "at" }));
    const res = await callback("?code=c1&state=s1", "google_oauth_state=s1");
    expect(getLocation(res)).toBe("/?google_error=no_id_token");
    expect(logErrorSpy).toHaveBeenCalledWith("[GoogleAuth] No id_token in token response");
  });

  it("an invalid id_token (signed by a foreign key) → invalid_token", async () => {
    fetchMock.mockImplementationOnce(async (input: unknown) => {
      if (String(input).includes("oauth2.googleapis.com/token")) return jsonRes(200, { id_token: makeGoogleIdToken({}, otherPrivateKey) });
      return jsonRes(200, { keys: JWKS_KEYS });
    });
    const res = await callback("?code=c1&state=s1", "google_oauth_state=s1");
    expect(getLocation(res)).toBe("/?google_error=invalid_token");
  });

  it("a verified token with an empty email → invalid_user_info (no db access)", async () => {
    fetchMock.mockImplementationOnce(async (input: unknown) => {
      if (String(input).includes("oauth2.googleapis.com/token")) return jsonRes(200, { id_token: makeGoogleIdToken({ email: "", sub: "sub1" }) });
      return jsonRes(200, { keys: JWKS_KEYS });
    });
    const res = await callback("?code=c1&state=s1", "google_oauth_state=s1");
    expect(getLocation(res)).toBe("/?google_error=invalid_user_info");
    expect(state.selectCalls).toBe(0);
  });

  it("any unexpected handler crash → callback_error", async () => {
    fetchMock.mockImplementationOnce(async () => {
      throw new Error("socket hangup");
    });
    const res = await callback("?code=c1&state=s1", "google_oauth_state=s1");
    expect(getLocation(res)).toBe("/?google_error=callback_error");
    expect(logErrorSpy).toHaveBeenCalledWith("[GoogleAuth/OAuth] Callback error", { error: "socket hangup" });
  });
});

describe("google-auth-router.coverage — GET /callback session issuance", () => {
  const callbackWithToken = async (idToken: string) => {
    fetchMock.mockImplementationOnce(async (input: unknown) => {
      if (String(input).includes("oauth2.googleapis.com/token")) return jsonRes(200, { id_token: idToken, access_token: "at" });
      return jsonRes(200, { keys: JWKS_KEYS });
    });
    return googleAuthRouter.request("/callback?code=c1&state=s1", { method: "GET", headers: { cookie: "google_oauth_state=s1" } });
  };

  it("existing Google-id user: stamps lastSignInAt+avatar, issues cookies and redirects home", async () => {
    state.selectQueue = [[DEFAULT_USER], [{ totpEnabled: false }]];
    const res = await callbackWithToken(makeGoogleIdToken());
    expect(res.status).toBe(302);
    expect(getLocation(res)).toBe("/");
    expect(state.updates[0]).toMatchObject({ lastSignInAt: expect.any(Date), avatar: "https://lh3.googleusercontent.com/a.jpg" });
    expect(createTokenSpy).toHaveBeenCalledWith({ userId: 3, username: "linkeduser", role: "user", tokenVersion: 2 });
    const cookies = res.headers.getSetCookie();
    expect(cookies).toContain("elbaz_auth=jwt:3:2");
    expect(cookies).toContain("elbaz_auth_flag=1");
    expect(cookies).toContain("elbaz_identity_switch=1"); // cache-purge marker for the identity flip
    expect(cookies.some((c) => c.includes("google_oauth_state=;") && c.includes("Max-Age=0"))).toBe(true); // state consumed
  });

  it("an existing user with 2FA enrolled is refused (no session without the second factor)", async () => {
    state.selectQueue = [[DEFAULT_USER], [{ totpEnabled: true }]];
    const res = await callbackWithToken(makeGoogleIdToken());
    expect(getLocation(res)).toBe("/?google_error=totp_required");
    expect(createTokenSpy).not.toHaveBeenCalled();
  });

  it("an email-matching local account with UNVERIFIED Google email is never linked", async () => {
    state.selectQueue = [[], [DEFAULT_USER]]; // no googleId match; email lookup FINDS the local row
    const res = await callbackWithToken(makeGoogleIdToken({ email_verified: false }));
    expect(getLocation(res)).toBe("/?google_error=email_not_verified");
    expect(state.selectCalls).toBe(2);
    expect(state.updates).toHaveLength(0);
  });

  it("linking by email requires DELIVERED verification provenance on the local row", async () => {
    state.selectQueue = [[], [{ ...DEFAULT_USER, emailVerificationSource: "approval", avatar: "existing.png" }]];
    const res = await callbackWithToken(makeGoogleIdToken());
    expect(getLocation(res)).toBe("/?google_error=email_not_confirmed");
    expect(state.updates).toHaveLength(0); // refused BEFORE any write
  });

  it("a delivered-provenance row is linked (googleId written, avatar only if empty) and signed in", async () => {
    state.selectQueue = [
      [],
      [{ ...DEFAULT_USER, emailVerificationSource: "delivered" }],
      [{ totpEnabled: false }],
    ];
    const res = await callbackWithToken(makeGoogleIdToken());
    expect(res.status).toBe(302);
    expect(getLocation(res)).toBe("/");
    expect(state.updates[0]).toMatchObject({ googleId: "google-sub-1234567890", lastSignInAt: expect.any(Date), avatar: "https://lh3.googleusercontent.com/a.jpg" });
    expect(createTokenSpy).toHaveBeenCalled();
  });

  it("gate ON: a new Google sign-up lands pending, alerts the owner and redirects to /login?approval=pending", async () => {
    state.selectQueue = [[], [], []]; // no googleId match, no email match, username free
    const res = await callbackWithToken(makeGoogleIdToken());
    expect(res.status).toBe(302);
    expect(getLocation(res)).toBe("/login?approval=pending");
    const values = state.inserts[0].values as Record<string, unknown>;
    expect(values).toMatchObject({
      username: "guser",
      passwordHash: null,
      googleId: "google-sub-1234567890",
      email: "guser@example.com",
      name: "Google User",
      avatar: "https://lh3.googleusercontent.com/a.jpg",
      approvalStatus: "pending",
    });
    expect(notifyAdminsOfRegistrationSpy).toHaveBeenCalledWith(expect.objectContaining({ userId: 55, username: "guser", frontendUrl: "https://app.test" }));
    expect(createTokenSpy).not.toHaveBeenCalled();
  });

  it("gate OFF: the new sign-up approves itself (decidedAt stamped) and gets a session immediately", async () => {
    gateState.enabled = false;
    state.selectQueue = [[], [], []];
    const res = await callbackWithToken(makeGoogleIdToken());
    expect(res.status).toBe(302);
    expect(getLocation(res)).toBe("/");
    const values = state.inserts[0].values as Record<string, unknown>;
    expect(values.approvalStatus).toBe("approved");
    expect(values.approvalDecidedAt).toBeInstanceOf(Date);
    expect(notifyAdminsOfRegistrationSpy).not.toHaveBeenCalled();
    expect(createTokenSpy).toHaveBeenCalledWith({ userId: 55, username: "guser", role: "user", tokenVersion: 0 });
    expect(getLocation(res)).toBe("/");
  });

  it("a tiny email local-part falls back to the user_<googleId-prefix> username", async () => {
    state.selectQueue = [[], [], []];
    const res = await callbackWithToken(makeGoogleIdToken({ email: "a@example.com" }));
    const values = state.inserts[0].values as Record<string, unknown>;
    expect(values.username).toBe("user_google"); // google-sub-1234567890 slice(0,6)
    expect(getLocation(res)).toBe("/login?approval=pending"); // gate ON default
  });

  it("an approved existing user whose gate verdict passes while pending → redirected to the login marker", async () => {
    state.selectQueue = [[{ ...DEFAULT_USER, approvalStatus: "pending" }], [{ totpEnabled: false }]];
    const res = await callbackWithToken(makeGoogleIdToken());
    expect(getLocation(res)).toBe("/login?approval=pending");
    expect(createTokenSpy).not.toHaveBeenCalled();
  });

  it("a REJECTED existing user is blocked even when the gate is OFF", async () => {
    gateState.enabled = false;
    state.selectQueue = [[{ ...DEFAULT_USER, approvalStatus: "rejected" }], [{ totpEnabled: false }]];
    const res = await callbackWithToken(makeGoogleIdToken());
    expect(getLocation(res)).toBe("/login?approval=rejected");
    expect(createTokenSpy).not.toHaveBeenCalled();
  });
});

describe("google-auth-router.coverage — POST / (GIS id-token flow)", () => {
  const gisPost = (idToken: string, nonce = "valid-nonce") => post({ idToken, nonce });

  it("rate-limited attempts get a 429 before any token work", async () => {
    checkRateLimitSpy.mockRejectedValueOnce(new Error("bucket empty"));
    const res = await gisPost(makeGoogleIdToken());
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ success: false, error: "Too many requests. Please try again later." });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a missing idToken → 400; a missing nonce → 400 (stale cached bundle)", async () => {
    const noToken = await post({});
    expect(noToken.status).toBe(400);
    expect(await noToken.json()).toEqual({ success: false, error: "ID token is required" });

    const noNonce = await post({ idToken: "abc.def.ghi" });
    expect(noNonce.status).toBe(400);
    expect(await noNonce.json()).toEqual({ success: false, error: "ID token nonce is required" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a malformed / unverifiable token → 401 'Invalid Google ID token'", async () => {
    const res = await gisPost("not-a-jwt");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ success: false, error: "Invalid Google ID token" });
    expect(logErrorSpy).toHaveBeenCalledWith("Google auth token verification failed", expect.objectContaining({ error: "Invalid token format", ip: "203.0.113.9" }));
  });

  it("the real crypto verification enforces: foreign signature, kid lookup, iss, aud, expiry and nonce binding", async () => {
    const cases: Array<[Record<string, unknown>, string, (typeof privateKey) | undefined]> = [
      [{}, "valid", undefined], // baseline — handled separately below
      [{ aud: "someone-elses-client-id" }, "Token audience mismatch", undefined],
      [{ iss: "https://evil.example.com" }, "Invalid token issuer: https://evil.example.com", undefined],
      [{ exp: Math.floor(Date.now() / 1000) - 5 }, "Token expired", undefined],
      [{ nonce: undefined }, "Token nonce missing", undefined],
      [{ nonce: "replayed-nonce" }, "Token nonce mismatch", undefined],
    ];
    for (const [overrides, expectedMessage] of cases.slice(1)) {
      const res = await gisPost(makeGoogleIdToken(overrides));
      expect(res.status).toBe(401);
      expect(logErrorSpy).toHaveBeenCalledWith("Google auth token verification failed", expect.objectContaining({ error: expectedMessage }));
    }
    // signed by a foreign key → signature verification fails
    const forged = await gisPost(makeGoogleIdToken({}, otherPrivateKey));
    expect(forged.status).toBe(401);
    expect(logErrorSpy).toHaveBeenCalledWith("Google auth token verification failed", expect.objectContaining({ error: "Token signature verification failed" }));
    // unknown kid → no matching JWKS key
    const badKid = await gisPost(makeGoogleIdToken({}, privateKey).replace(/^ey[^.]+/, b64url(JSON.stringify({ alg: "RS256", kid: "unknown-kid", typ: "JWT" }))));
    expect(badKid.status).toBe(401);
    expect(logErrorSpy).toHaveBeenCalledWith("Google auth token verification failed", expect.objectContaining({ error: "No matching Google key found for kid: unknown-kid" }));
  });

  it("happy path: an existing Google-id user signs in, avatar+lastSignInAt stamped, session cookies set, no body token", async () => {
    state.selectQueue = [[DEFAULT_USER], [{ totpEnabled: false }]];
    const res = await gisPost(makeGoogleIdToken());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; user: Record<string, unknown> };
    expect(body.success).toBe(true);
    expect(body.user).toEqual({
      id: 3,
      username: "linkeduser",
      name: "Linked User",
      email: "guser@example.com",
      role: "user",
      avatar: null,
    });
    expect(state.updates[0]).toMatchObject({ lastSignInAt: expect.any(Date), avatar: "https://lh3.googleusercontent.com/a.jpg" });
    expect(serializeAuthCookieSpy).toHaveBeenCalledWith(expect.anything(), "jwt:3:2");
    const cookies = res.headers.getSetCookie();
    expect(cookies).toContain("elbaz_auth=jwt:3:2");
    expect(cookies).toContain("elbaz_auth_flag=1");
  });

  it("an existing Google-id user with the approval gate PENDING → 403 approval_pending (no session)", async () => {
    state.selectQueue = [[{ ...DEFAULT_USER, approvalStatus: "pending" }], [{ totpEnabled: false }]];
    const res = await gisPost(makeGoogleIdToken());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ success: false, error: "approval_pending" });
    expect(createTokenSpy).not.toHaveBeenCalled();
  });

  it("a REJECTED Google-id user → 403 approval_rejected even with the gate OFF", async () => {
    gateState.enabled = false;
    state.selectQueue = [[{ ...DEFAULT_USER, approvalStatus: "rejected" }], [{ totpEnabled: false }]];
    const res = await gisPost(makeGoogleIdToken());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ success: false, error: "approval_rejected" });
  });

  it("a 2FA-enrolled Google-id user → 403 totp_required (password login is the only second-factor lane)", async () => {
    state.selectQueue = [[DEFAULT_USER], [{ totpEnabled: true }]];
    const res = await gisPost(makeGoogleIdToken());
    expect(res.status).toBe(403);
    const body = (await res.json()) as { success: boolean; error: string };
    expect(body.error).toBe("totp_required");
    expect(createTokenSpy).not.toHaveBeenCalled();
  });

  it("an UNVERIFIED Google email with an existing local account → 403 EMAIL_NOT_VERIFIED before any lookup", async () => {
    state.selectQueue = [[]];
    const res = await gisPost(makeGoogleIdToken({ email_verified: false }));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { success: boolean; code: string };
    expect(body.code).toBe("EMAIL_NOT_VERIFIED");
    expect(state.selectCalls).toBe(1); // only the googleId probe ran
  });

  it("a non-delivered email provenance refuses to link → 403 EMAIL_NOT_CONFIRMED (no write)", async () => {
    state.selectQueue = [[], [{ ...DEFAULT_USER, emailVerificationSource: "self-registered" }]];
    const res = await gisPost(makeGoogleIdToken());
    expect(res.status).toBe(403);
    const body = (await res.json()) as { success: boolean; code: string };
    expect(body.code).toBe("EMAIL_NOT_CONFIRMED");
    expect(state.updates).toHaveLength(0);
  });

  it("a delivered-provenance account links (googleId + avatar when empty) and issues the session", async () => {
    state.selectQueue = [
      [],
      [{ ...DEFAULT_USER, emailVerificationSource: "delivered" }],
      [{ totpEnabled: false }],
    ];
    const res = await gisPost(makeGoogleIdToken());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; user: { id: number; username: string } };
    expect(body.user).toMatchObject({ id: 3, username: "linkeduser" });
    expect(state.updates[0]).toMatchObject({ googleId: "google-sub-1234567890", lastSignInAt: expect.any(Date), avatar: "https://lh3.googleusercontent.com/a.jpg" });
    expect(createTokenSpy).toHaveBeenCalledWith({ userId: 3, username: "linkeduser", role: "user", tokenVersion: 2 });
  });

  it("no local account + gate ON → creates a PENDING account, alerts the owner, answers 403 approval_pending", async () => {
    state.selectQueue = [[], [], []]; // googleId probe, email probe, username probe
    const res = await gisPost(makeGoogleIdToken());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ success: false, pendingApproval: true, error: "approval_pending" });
    const values = state.inserts[0].values as Record<string, unknown>;
    expect(values).toMatchObject({
      username: "guser",
      passwordHash: null,
      googleId: "google-sub-1234567890",
      email: "guser@example.com",
      approvalStatus: "pending",
    });
    expect(notifyAdminsOfRegistrationSpy).toHaveBeenCalledWith(expect.objectContaining({ userId: 55, username: "guser", email: "guser@example.com" }));
  });

  it("no local account + gate OFF → creates APPROVED, re-reads the row and issues the session", async () => {
    gateState.enabled = false;
    state.selectQueue = [
      [],
      [],
      [],
      [{ ...DEFAULT_USER, id: 55, username: "guser", email: "guser@example.com", approvalStatus: "approved", emailVerificationSource: "approval" }],
      [{ totpEnabled: false }],
    ];
    const res = await gisPost(makeGoogleIdToken());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; user: { id: number; username: string } };
    expect(body.user).toMatchObject({ id: 55, username: "guser" });
    const values = state.inserts[0].values as Record<string, unknown>;
    expect(values.approvalStatus).toBe("approved");
    expect(values.approvalDecidedAt).toBeInstanceOf(Date);
    expect(notifyAdminsOfRegistrationSpy).not.toHaveBeenCalled(); // nothing pending to approve
    expect(createTokenSpy).toHaveBeenCalledWith({ userId: 55, username: "guser", role: "user", tokenVersion: 2 });
  });

  it("an insert with an invalid insertId fails closed → 500 'Account creation failed'", async () => {
    state.selectQueue = [[], [], []];
    state.insertId = 0;
    const res = await gisPost(makeGoogleIdToken());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: "Account creation failed" });
  });

  it("gate OFF but the row re-read fails right after insert → 500 'Account creation failed'", async () => {
    gateState.enabled = false;
    state.selectQueue = [[], [], [], []]; // re-read finds nothing
    const res = await gisPost(makeGoogleIdToken());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: "Account creation failed" });
    expect(logErrorSpy).toHaveBeenCalledWith("Google auth — gate-open row re-read failed right after insert", { userId: 55 });
  });

  it("an unexpected handler error (db failure) → 500 'Internal server error'", async () => {
    state.selectQueue = [new Error("db exploded")] as unknown as Array<Array<Record<string, unknown>>>;
    const res = await gisPost(makeGoogleIdToken());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: "Internal server error" });
  });
});
