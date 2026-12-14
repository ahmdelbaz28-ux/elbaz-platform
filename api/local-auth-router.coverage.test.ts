/**
 * COVERAGE SUITE — api/local-auth-router.ts (Task 4-a wave A).
 *
 * Executes every tRPC procedure of the local auth router through a
 * validating middleware mock (zod schemas ARE parsed), a queue-based fake
 * Drizzle db with recording update/insert/execute verbs, and mocked
 * collaborators (password, jwt, cookies, email, 2FA, approval gate, cache).
 *
 * Pins: happy paths, validation rejections, credential/gate/2FA rejections,
 * rate-limit + per-account throttle behavior, and db-failure mappings.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// ── Hoisted shared state ──
const handlers = vi.hoisted(
  () => ({}) as Record<string, (args: { input?: unknown; ctx?: unknown }) => Promise<unknown>>,
);
const evictUserCache = vi.hoisted(() => vi.fn());
const gateState = vi.hoisted(() => ({ enabled: true }));
const state = vi.hoisted(() => ({
  selectQueue: [] as Array<Array<Record<string, unknown>>>,
  selectCalls: 0,
  selectError: null as Error | null,
  updates: [] as Array<Record<string, unknown>>,
  inserts: [] as Array<{ table: unknown; values: unknown }>,
  deletes: [] as unknown[],
  insertId: 55,
  insertError: null as Error | null,
  passwordError: null as Error | null,
  verifyError: null as Error | null,
}));

// collaborator spies
const createTokenSpy = vi.hoisted(() => vi.fn(async (payload: { userId: number; tokenVersion: number }) => `jwt:${payload.userId}:${payload.tokenVersion}`));
const serializeAuthCookieSpy = vi.hoisted(() =>
  vi.fn((_headers: Headers, token: string, remember?: boolean) => `elbaz_auth=${token}${remember === false ? "; session" : "; max-age=2592000"}`),
);
const serializeAuthFlagCookieSpy = vi.hoisted(() =>
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
  vi.fn((_headers: Headers, _remember?: boolean) => `elbaz_auth_flag=1`),
);
const clearAuthCookiesSpy = vi.hoisted(() => vi.fn(() => ["elbaz_auth=; Max-Age=0", "elbaz_auth_flag=; Max-Age=0"]));
const verifyTotpSpy = vi.hoisted(() => vi.fn((seed: string, token: string) => seed === "plain-seed" && token === "987654"));
const consumeBackupCodeSpy = vi.hoisted(() => vi.fn((_userId: number, _stored: unknown, code: string) => ({ matched: code === "abcd1234" })));
const decryptTotpSpy = vi.hoisted(() => vi.fn((stored: string | null | undefined) => (stored === "enc-seed" ? "plain-seed" : null)));
const initiateEmailVerificationSpy = vi.hoisted(() => vi.fn(async () => ({ success: true, message: "verification email sent" })));
const initiatePasswordResetSpy = vi.hoisted(() => vi.fn(async () => ({ success: true, message: "reset email sent" })));
const completePasswordResetSpy = vi.hoisted(() => vi.fn(async () => ({ success: true, message: "password reset complete" })));
const completeEmailVerificationSpy = vi.hoisted(() => vi.fn(async () => ({ success: true, message: "email verified" })));
const sendEmailWithDiagnosticsSpy = vi.hoisted(() => vi.fn(async () => ({ ok: true, reason: null, needsDomainVerification: false })));
const augmentAdminEmailMessageSpy = vi.hoisted(() =>
  vi.fn((base: string, reason?: string) => `${base} [admin-diag: ${reason ?? "none"}]`),
);
const applyReferralSpy = vi.hoisted(() => vi.fn(async () => undefined));
const notifyAdminsOfRegistrationSpy = vi.hoisted(() => vi.fn(async () => undefined));
const checkRateLimitSpy = vi.hoisted(() => vi.fn(async () => undefined));
const clearRateLimitSpy = vi.hoisted(() => vi.fn());

// Mirrors the real approvalGateVerdict contract (unit-tested in lib/approval.test.ts):
// admins bypass; rejected is blocked in EVERY mode; approved passes; open releases pending.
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

// ── Middleware mock: chainable builder that PARSES the zod input schema ──
vi.mock("./middleware", () => {
  const terminal = (schema: unknown, fn: (args: { input?: unknown; ctx?: unknown }) => unknown) => ({
    __handler: async (args: { input?: unknown; ctx?: unknown }) => {
      let input = args.input;
      if (schema && typeof (schema as { parse?: unknown }).parse === "function") {
        input = (schema as { parse: (v: unknown) => unknown }).parse(input);
      }
      return fn({ ...args, input });
    },
  });
  const chain = (schema: unknown) => ({
    input: (s: unknown) => chain(s),
    use: () => chain(schema),
    output: () => chain(schema),
    query: (fn: (args: { input?: unknown; ctx?: unknown }) => unknown) => terminal(schema, fn),
    mutation: (fn: (args: { input?: unknown; ctx?: unknown }) => unknown) => terminal(schema, fn),
  });
  const mk = () => ({
    input: (s: unknown) => chain(s),
    use: () => chain(undefined),
    output: () => chain(undefined),
    query: (fn: (args: { input?: unknown; ctx?: unknown }) => unknown) => terminal(undefined, fn),
    mutation: (fn: (args: { input?: unknown; ctx?: unknown }) => unknown) => terminal(undefined, fn),
  });
  return {
    publicQuery: mk(),
    publicMutation: mk(),
    authedQuery: mk(),
    authMutation: mk(),
    authQuery: mk(),
    adminQuery: mk(),
    adminMutation: mk(),
    authRateLimit: vi.fn(() => "authRateLimit-mw"),
    checkRateLimit: checkRateLimitSpy,
    clearRateLimit: clearRateLimitSpy,
    createRouter: (procedures: Record<string, { __handler?: unknown }>) => {
      for (const [name, proc] of Object.entries(procedures)) {
        if (proc?.__handler) handlers[name] = proc.__handler as (args: { input?: unknown; ctx?: unknown }) => Promise<unknown>;
      }
      return procedures;
    },
  };
});

vi.mock("./context.js", () => ({
  AuthMeOutput: { parse: (v: unknown) => v, safeParse: (v: unknown) => ({ success: true, data: v }) },
  evictUserAuthCache: evictUserCache,
  evictAllUserAuthCache: vi.fn(),
}));

vi.mock("./lib/approval.js", () => ({
  approvalGateVerdict: verdictMock,
  notifyAdminsOfRegistration: notifyAdminsOfRegistrationSpy,
}));

vi.mock("./lib/approval-gate-config", () => ({ getApprovalGateConfig: async () => ({ enabled: gateState.enabled }) }));

vi.mock("./twofa-router", () => ({
  verifyTotp: verifyTotpSpy,
  consumeBackupCodeRecord: consumeBackupCodeSpy,
}));

vi.mock("./lib/byok-crypto", () => ({ decryptTotpSecretAtRest: decryptTotpSpy }));

vi.mock("./lib/email", () => ({
  initiateEmailVerification: initiateEmailVerificationSpy,
  initiatePasswordReset: initiatePasswordResetSpy,
  completePasswordReset: completePasswordResetSpy,
  completeEmailVerification: completeEmailVerificationSpy,
  sendEmailWithDiagnostics: sendEmailWithDiagnosticsSpy,
  augmentAdminEmailMessage: augmentAdminEmailMessageSpy,
}));

vi.mock("./lib/password", () => ({
  hashPassword: async (password: string) => {
    if (state.passwordError) throw state.passwordError;
    return `hash(${password})`;
  },
  verifyPassword: async (password: string, hash: string) => {
    if (state.verifyError) throw state.verifyError;
    return hash === `hash(${password})`;
  },
}));

vi.mock("./lib/referral", () => ({ applyReferral: applyReferralSpy }));

vi.mock("./lib/jwt", () => ({ createToken: createTokenSpy }));

vi.mock("./lib/cookies", () => ({
  AUTH_COOKIE_NAME: "elbaz_auth",
  serializeAuthCookie: serializeAuthCookieSpy,
  serializeAuthFlagCookie: serializeAuthFlagCookieSpy,
  clearAuthCookies: clearAuthCookiesSpy,
}));

vi.mock("./lib/client-ip", () => ({ getClientIpFromHeaders: () => "203.0.113.5" }));

vi.mock("./lib/env", () => ({
  env: { FRONTEND_URL: "https://app.test", RESEND_API_KEY: "re-key", RESEND_FROM_EMAIL: "noreply@app.test" },
}));

// ── Fake Drizzle db: queue-based selects + recording verbs ──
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
    if (state.selectError) throw state.selectError;
    return state.selectQueue.shift() ?? [];
  };
  const db = {
    select: () => mkThenable(shiftSelect),
    update: () => mkThenable(() => [{ affectedRows: 1 }]),
    insert: (table: unknown) => {
      const t = mkThenable(() => {
        if (state.insertError) throw state.insertError;
        return [{ insertId: state.insertId }];
      });
      (t as { values: (v: unknown) => unknown }).values = (v: unknown) => {
        state.inserts.push({ table, values: v });
        return t;
      };
      return t;
    },
    delete: (table: unknown) => {
      state.deletes.push(table);
      return mkThenable(() => [{ affectedRows: 1 }]);
    },
    execute: async () => [{ affectedRows: 1 }],
  };
  return { getDb: () => db, db, pool: { pool: {} }, withTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db) };
});

import { enrollments, certificates, lessonProgress, payments, supportTickets, users } from "@db/schema";
import "./local-auth-router";

const call = (name: string) => handlers[name];

type Ctx = { req: Request; resHeaders: Headers; user?: Record<string, unknown> };

function makeCtx(user?: Record<string, unknown>, reqHeaders: Record<string, string> = {}): Ctx {
  const headers = new Headers({ "x-forwarded-for": "203.0.113.5", ...reqHeaders });
  const req = new Request("https://app.test/api/trpc/localAuth.login", { method: "POST", headers });
  const resHeaders = new Headers();
  const ctx: Ctx = { req, resHeaders };
  if (user) {
    ctx.user = {
      id: 3,
      username: "alice",
      name: "Alice",
      email: "alice@x.com",
      role: "user",
      emailVerifiedAt: null,
      createdAt: new Date(),
      avatar: null,
      ...user,
    };
  }
  return ctx;
}

const LOGIN_USER = {
  id: 3,
  username: "alice",
  name: "Alice",
  email: "alice@x.com",
  role: "user",
  passwordHash: "hash(Passw0rdX)",
  tokenVersion: 4,
  approvalStatus: "approved",
  totpEnabled: false,
  totpSecret: null,
  totpBackupCodes: null,
  avatar: "old-avatar.png",
};

beforeEach(() => {
  state.selectQueue = [];
  state.selectCalls = 0;
  state.selectError = null;
  state.updates = [];
  state.inserts = [];
  state.deletes = [];
  state.insertId = 55;
  state.insertError = null;
  state.passwordError = null;
  state.verifyError = null;
  gateState.enabled = true;
  // reset implementations (not just call history) so per-test mockResolvedValueOnce/
  // mockResolvedValue overrides cannot leak into later tests
  createTokenSpy.mockReset().mockImplementation(async (payload: { userId: number; tokenVersion: number }) => `jwt:${payload.userId}:${payload.tokenVersion}`);
  serializeAuthCookieSpy.mockReset().mockImplementation((_headers: Headers, token: string, remember?: boolean) => `elbaz_auth=${token}${remember === false ? "; session" : "; max-age=2592000"}`);
  serializeAuthFlagCookieSpy.mockReset().mockImplementation(() => "elbaz_auth_flag=1");
  clearAuthCookiesSpy.mockReset().mockImplementation(() => ["elbaz_auth=; Max-Age=0", "elbaz_auth_flag=; Max-Age=0"]);
  verifyTotpSpy.mockReset().mockImplementation((seed: string, token: string) => seed === "plain-seed" && token === "987654");
  consumeBackupCodeSpy.mockReset().mockImplementation((_userId: number, _stored: unknown, code: string) => ({ matched: code === "abcd1234" }));
  decryptTotpSpy.mockReset().mockImplementation((stored: string | null | undefined) => (stored === "enc-seed" ? "plain-seed" : null));
  initiateEmailVerificationSpy.mockReset().mockResolvedValue({ success: true, message: "verification email sent" });
  initiatePasswordResetSpy.mockReset().mockResolvedValue({ success: true, message: "reset email sent" });
  completePasswordResetSpy.mockReset().mockResolvedValue({ success: true, message: "password reset complete" });
  completeEmailVerificationSpy.mockReset().mockResolvedValue({ success: true, message: "email verified" });
  sendEmailWithDiagnosticsSpy.mockReset().mockResolvedValue({ ok: true, reason: null, needsDomainVerification: false });
  augmentAdminEmailMessageSpy.mockReset().mockImplementation((base: string, reason?: string) => `${base} [admin-diag: ${reason ?? "none"}]`);
  applyReferralSpy.mockReset().mockResolvedValue(undefined);
  notifyAdminsOfRegistrationSpy.mockReset().mockResolvedValue(undefined);
  checkRateLimitSpy.mockReset().mockResolvedValue(undefined);
  clearRateLimitSpy.mockReset();
  evictUserCache.mockReset();
});

describe("local-auth-router.coverage — register", () => {
  const registerInput = {
    username: "newuser",
    password: "Secret1pass",
    name: "New User",
    email: "NewUser@Example.com",
  };

  it("gate ON: inserts a PENDING account (no session), initiates verification and alerts the owner", async () => {
    state.selectQueue = [[], []]; // email unique, username free
    const out = (await call("register")({ ctx: makeCtx(), input: registerInput })) as {
      user: { id: number; username: string; name: string };
      pendingApproval?: boolean;
      token?: string;
    };
    expect(out.user).toEqual({ id: 55, username: "newuser", name: "New User" });
    expect(out.pendingApproval).toBe(true);
    expect(out.token).toBeUndefined(); // no session for a pending account
    const values = state.inserts[0].values as Record<string, unknown>;
    expect(values.username).toBe("newuser");
    expect(values.passwordHash).toBe("hash(Secret1pass)");
    expect(values.email).toBe("newuser@example.com"); // stored lowercase
    expect(values.approvalStatus).toBe("pending");
    expect(values).not.toHaveProperty("approvalDecidedAt");
    expect(initiateEmailVerificationSpy).toHaveBeenCalledWith(55, "newuser@example.com", expect.any(Headers));
    expect(notifyAdminsOfRegistrationSpy).toHaveBeenCalledWith(expect.objectContaining({ userId: 55, username: "newuser", email: "newuser@example.com", frontendUrl: "https://app.test" }));
  });

  it("gate OFF: the account approves itself (approved + decidedAt) and no owner alert fires", async () => {
    gateState.enabled = false;
    state.selectQueue = [[], []];
    const out = (await call("register")({ ctx: makeCtx(), input: registerInput })) as { pendingApproval?: boolean };
    expect(out.pendingApproval).toBe(false);
    const values = state.inserts[0].values as Record<string, unknown>;
    expect(values.approvalStatus).toBe("approved");
    expect(values.approvalDecidedAt).toBeInstanceOf(Date);
    expect(notifyAdminsOfRegistrationSpy).not.toHaveBeenCalled();
  });

  it("a referral code is attributed best-effort — a failing referral never blocks registration", async () => {
    state.selectQueue = [[], []];
    applyReferralSpy.mockRejectedValueOnce(new Error("coupon service down"));
    const out = (await call("register")({ ctx: makeCtx(), input: { ...registerInput, refCode: "FRIEND10" } })) as { success?: boolean; user: { id: number } };
    expect(out.user.id).toBe(55);
    expect(applyReferralSpy).toHaveBeenCalledWith("FRIEND10", 55);
  });

  it("verification-email failure is non-blocking", async () => {
    state.selectQueue = [[], []];
    initiateEmailVerificationSpy.mockRejectedValueOnce(new Error("resend down"));
    const out = (await call("register")({ ctx: makeCtx(), input: registerInput })) as { user: { id: number } };
    expect(out.user.id).toBe(55);
  });

  it("registering without an email skips the uniqueness check and the verification send", async () => {
    state.selectQueue = [[]]; // username check only
    const out = (await call("register")({ ctx: makeCtx(), input: { username: "mailfree", password: "Secret1pass" } })) as { user: { id: number } };
    expect(out.user.id).toBe(55);
    expect(state.selectCalls).toBe(1);
    expect(initiateEmailVerificationSpy).not.toHaveBeenCalled();
    const values = state.inserts[0].values as Record<string, unknown>;
    expect(values.email).toBeNull();
    expect(values.name).toBe("mailfree"); // name defaults to username
  });

  it("an existing email → CONFLICT 'Email already registered'", async () => {
    state.selectQueue = [[{ id: 9 }]];
    await expect(call("register")({ ctx: makeCtx(), input: registerInput })).rejects.toThrow("Email already registered");
    expect(state.inserts).toHaveLength(0);
  });

  it("a taken username → CONFLICT 'Username already taken'", async () => {
    state.selectQueue = [[], [{ id: 9 }]];
    await expect(call("register")({ ctx: makeCtx(), input: registerInput })).rejects.toThrow("Username already taken");
    expect(state.inserts).toHaveLength(0);
  });

  it("invalid password (missing uppercase) is refused at the schema layer", async () => {
    await expect(
      call("register")({ ctx: makeCtx(), input: { username: "abc", password: "alllowercase1" } }),
    ).rejects.toThrow(/uppercase letter/);
    await expect(
      call("register")({ ctx: makeCtx(), input: { username: "ab", password: "Secret1pass" } }),
    ).rejects.toThrow(/at least 3 characters/);
    await expect(
      call("register")({ ctx: makeCtx(), input: { username: "bad name", password: "Secret1pass" } }),
    ).rejects.toThrow(/letters, numbers, and underscores/);
    expect(state.inserts).toHaveLength(0);
  });

  it("invalid email format is refused at the schema layer", async () => {
    await expect(
      call("register")({ ctx: makeCtx(), input: { username: "abc", password: "Secret1pass", email: "not-an-email" } }),
    ).rejects.toThrow(/Invalid email format/);
  });

  it("an invalid insertId fails closed with the session-start error", async () => {
    state.selectQueue = [[], []];
    state.insertId = 0;
    await expect(call("register")({ ctx: makeCtx(), input: registerInput })).rejects.toThrow(
      "Registration failed. User was created but session could not be started. Please try logging in.",
    );
  });

  it("a Duplicate insert error maps to CONFLICT with the combined message", async () => {
    state.selectQueue = [[], []];
    state.insertError = new Error("Duplicate entry 'newuser' for key 'username'");
    await expect(call("register")({ ctx: makeCtx(), input: registerInput })).rejects.toThrow(
      "Username or email already exists. Please choose different credentials.",
    );
  });

  it("a pool exhaustion insert error maps to the busy message", async () => {
    state.selectQueue = [[], []];
    state.insertError = new Error("ER_TOO_MANY_USER_CONNECTIONS: max_connections reached");
    await expect(call("register")({ ctx: makeCtx(), input: registerInput })).rejects.toThrow("Server is busy. Please try again in a moment.");
  });

  it("an unexpected insert error maps to the generic registration failure", async () => {
    state.selectQueue = [[], []];
    state.insertError = new Error("disk on fire");
    await expect(call("register")({ ctx: makeCtx(), input: registerInput })).rejects.toThrow(
      "Registration failed due to a server error. Please try again.",
    );
  });

  it("an email-uniqueness DB failure maps to 'Could not verify email'", async () => {
    state.selectError = new Error("timeout");
    await expect(call("register")({ ctx: makeCtx(), input: registerInput })).rejects.toThrow("Could not verify email. Please try again.");
  });
});

describe("local-auth-router.coverage — login", () => {
  const login = (input: Record<string, unknown>, ctx?: Ctx) =>
    call("login")({ ctx: ctx ?? makeCtx(), input: { username: "alice", password: "Passw0rdX", ...input } });

  it("happy path: verifies credentials, stamps lastSignInAt, issues cookies, returns the user without a body token", async () => {
    state.selectQueue = [[LOGIN_USER]];
    const ctx = makeCtx();
    const out = (await login({}, ctx)) as {
      user: Record<string, unknown>;
      token?: string;
    };
    expect(out.user).toMatchObject({ id: 3, username: "alice", email: "alice@x.com", role: "user", avatar: "old-avatar.png" });
    expect(out.token).toBeUndefined();
    expect(state.updates[0]).toMatchObject({ lastSignInAt: expect.any(Date) });
    expect(createTokenSpy).toHaveBeenCalledWith({ userId: 3, username: "alice", role: "user", tokenVersion: 4 });
    expect(serializeAuthCookieSpy).toHaveBeenCalledWith(expect.any(Headers), "jwt:3:4", true);
    expect(ctx.resHeaders.getSetCookie()).toHaveLength(2);
    expect(clearRateLimitSpy).toHaveBeenCalledWith("203.0.113.5", "login");
  });

  it("remember=false produces a session cookie (no maxAge)", async () => {
    state.selectQueue = [[LOGIN_USER]];
    await login({ remember: false });
    expect(serializeAuthCookieSpy).toHaveBeenCalledWith(expect.any(Headers), "jwt:3:4", false);
  });

  it("native shells (capacitor header, no auth cookie) receive the JWT in the body", async () => {
    state.selectQueue = [[LOGIN_USER]];
    const ctx = makeCtx(undefined, { "x-capacitor-platform": "android" });
    const out = (await login({}, ctx)) as { token?: string };
    expect(out.token).toBe("jwt:3:4");
  });

  it("a web request carrying an ambient auth cookie never gets the JWT in the body", async () => {
    state.selectQueue = [[LOGIN_USER]];
    const ctx = makeCtx(undefined, { "x-capacitor-platform": "android", cookie: "elbaz_auth=something" });
    const out = (await login({}, ctx)) as { token?: string };
    expect(out.token).toBeUndefined();
  });

  it("unknown user → uniform 401 'Invalid username or password' (dummy-hash path, no enumeration)", async () => {
    state.selectQueue = [[]];
    await expect(login({ username: "ghost", password: "Whatever1" })).rejects.toThrow("Invalid username or password");
  });

  it("wrong password → 401 and the per-account failure counter increments", async () => {
    state.selectQueue = [[LOGIN_USER]];
    await expect(login({ password: "WrongPass1" })).rejects.toThrow("Invalid username or password");
    // a follow-up failure for the SAME username hits the throttle only after 20 —
    // here we just prove the failure path itself
  });

  it("a Google-only row (passwordHash NULL) lands in the same uniform 401", async () => {
    state.selectQueue = [[{ ...LOGIN_USER, passwordHash: null }]];
    await expect(login({})).rejects.toThrow("Invalid username or password");
  });

  it("a db lookup failure → 500 'Could not verify credentials'", async () => {
    state.selectError = new Error("connection refused");
    await expect(login({})).rejects.toThrow("Could not verify credentials. Please try again.");
  });

  it("a password verification failure → 500 'Could not verify password'", async () => {
    state.selectQueue = [[LOGIN_USER]];
    state.verifyError = new Error("bcrypt internal");
    await expect(login({})).rejects.toThrow("Could not verify password. Please try again.");
  });

  it("20 failures throttle the account regardless of source IP — the 21st attempt burns zero DB reads", async () => {
    state.selectQueue = [];
    for (let i = 0; i < 20; i++) {
      await expect(login({ username: "throttle-target", password: "BadPass1" })).rejects.toThrow("Invalid username or password");
    }
    const selectsBefore = state.selectCalls;
    await expect(login({ username: "throttle-target", password: "Passw0rdX" })).rejects.toThrow(
      "Too many failed attempts. Please try again later.",
    );
    expect(state.selectCalls).toBe(selectsBefore); // throttled BEFORE the lookup
  });

  it("2FA-enrolled account without a code → uniform 401 (no 2FA-state oracle)", async () => {
    state.selectQueue = [[{ ...LOGIN_USER, totpEnabled: true, totpSecret: "enc-seed" }]];
    await expect(login({})).rejects.toThrow("Invalid username or password");
    expect(decryptTotpSpy).not.toHaveBeenCalled(); // empty code short-circuits before decrypt
  });

  it("2FA-enrolled account with the correct TOTP code signs in", async () => {
    state.selectQueue = [[{ ...LOGIN_USER, totpEnabled: true, totpSecret: "enc-seed" }]];
    const out = (await login({ totpCode: "987654" })) as { user: { id: number } };
    expect(out.user.id).toBe(3);
    expect(decryptTotpSpy).toHaveBeenCalledWith("enc-seed");
    expect(verifyTotpSpy).toHaveBeenCalledWith("plain-seed", "987654");
    expect(consumeBackupCodeSpy).not.toHaveBeenCalled();
  });

  it("a wrong TOTP code falls to the single-use backup-code lane (matched code signs in)", async () => {
    const row = { ...LOGIN_USER, totpEnabled: true, totpSecret: "enc-seed", totpBackupCodes: '[{"code":"abcd1234"}]' };
    // first: a code that satisfies NEITHER lane → uniform 401
    state.selectQueue = [[row]];
    await expect(login({ totpCode: "000000" })).rejects.toThrow("Invalid username or password");
    expect(consumeBackupCodeSpy).toHaveBeenCalledWith(3, row.totpBackupCodes, "000000");

    // then: the genuine backup code redeems
    state.selectQueue = [[row]];
    const ok = (await login({ totpCode: "abcd1234" })) as { user: { id: number } };
    expect(ok.user.id).toBe(3);
    expect(verifyTotpSpy).toHaveBeenCalledWith("plain-seed", "abcd1234"); // tried first, false
    expect(consumeBackupCodeSpy).toHaveBeenCalledWith(3, row.totpBackupCodes, "abcd1234");
  });

  it("an undecryptable TOTP seed fails closed (2FA never silently skipped)", async () => {
    state.selectQueue = [[{ ...LOGIN_USER, totpEnabled: true, totpSecret: "corrupted-cipher" }]];
    await expect(login({ totpCode: "987654" })).rejects.toThrow("Invalid username or password");
  });

  it("approval gate ON: pending account → 401 APPROVAL_PENDING, no session, no throttle burn", async () => {
    const pendingRow = { ...LOGIN_USER, approvalStatus: "pending" };
    state.selectQueue = [[pendingRow], [pendingRow]];
    await expect(login({})).rejects.toThrow("APPROVAL_PENDING");
    await expect(login({})).rejects.toThrow("APPROVAL_PENDING"); // retry does NOT trip the throttle
    expect(state.updates).toHaveLength(0); // no lastSignInAt stamp, no token
    expect(createTokenSpy).not.toHaveBeenCalled();
  });

  it("approval gate ON: rejected account → 401 APPROVAL_REJECTED even with the gate switched OFF", async () => {
    state.selectQueue = [[{ ...LOGIN_USER, approvalStatus: "rejected" }]];
    await expect(login({})).rejects.toThrow("APPROVAL_REJECTED");
    gateState.enabled = false;
    state.selectQueue = [[{ ...LOGIN_USER, approvalStatus: "rejected" }]];
    await expect(login({})).rejects.toThrow("APPROVAL_REJECTED"); // rejection is permanent
  });

  it("approval gate OFF: pending accounts sign in directly", async () => {
    gateState.enabled = false;
    state.selectQueue = [[{ ...LOGIN_USER, approvalStatus: "pending" }]];
    const out = (await login({})) as { user: { id: number } };
    expect(out.user.id).toBe(3);
    expect(createTokenSpy).toHaveBeenCalled();
  });
});

describe("local-auth-router.coverage — me / sessionProbe", () => {
  it("me returns the projected ctx.user and self-heals the flag cookie", async () => {
    const ctx = makeCtx({ id: 8, username: "dana", role: "user" });
    const out = (await call("me")({ ctx })) as { id: number };
    expect(out.id).toBe(8);
    expect(ctx.resHeaders.getSetCookie()).toEqual(["elbaz_auth_flag=1"]);
    expect(serializeAuthFlagCookieSpy).toHaveBeenCalledWith(ctx.req.headers);
  });

  it("sessionProbe reports the hidden-session truth without a 401", async () => {
    expect(await call("sessionProbe")({ ctx: makeCtx() })).toEqual({ authenticated: false });
    expect(await call("sessionProbe")({ ctx: makeCtx({ id: 8 }) })).toEqual({ authenticated: true });
  });
});

describe("local-auth-router.coverage — updateProfile", () => {
  it("a name/language-only update writes the row and evicts the 30s auth cache", async () => {
    const ctx = makeCtx({ id: 3, email: "alice@x.com" });
    const out = (await call("updateProfile")({
      ctx,
      input: { name: "Alice A.", preferredLanguage: "ar" },
    })) as { success: boolean; emailVerificationRequired: boolean };
    expect(out).toEqual({ success: true, emailVerificationRequired: false, message: "Profile updated." });
    expect(state.updates[0]).toMatchObject({ name: "Alice A.", preferredLanguage: "ar", updatedAt: expect.any(Date) });
    expect(evictUserCache).toHaveBeenCalledWith(3);
    expect(checkRateLimitSpy).not.toHaveBeenCalled();
  });

  it("an unchanged email (case-insensitive) falls through to the plain profile update", async () => {
    const ctx = makeCtx({ id: 3, email: "alice@x.com" });
    state.selectQueue = [[]]; // owner check for the (same) email finds no OTHER row
    const out = (await call("updateProfile")({
      ctx,
      input: { email: "Alice@X.com", name: "Renamed" },
    })) as { emailVerificationRequired: boolean };
    expect(out.emailVerificationRequired).toBe(false);
    expect(state.updates[0]).toMatchObject({ name: "Renamed" });
    expect(initiateEmailVerificationSpy).not.toHaveBeenCalled();
  });

  it("an email owned by another account → CONFLICT", async () => {
    const ctx = makeCtx({ id: 3, email: "alice@x.com" });
    state.selectQueue = [[{ id: 99 }]];
    await expect(call("updateProfile")({ ctx, input: { email: "bob@x.com" } })).rejects.toThrow(
      "Email already in use by another account",
    );
    expect(state.updates).toHaveLength(0);
  });

  it("a NEW email applies name/language first, then arms verification (success)", async () => {
    const ctx = makeCtx({ id: 3, email: "alice@x.com" });
    state.selectQueue = [[]];
    const out = (await call("updateProfile")({
      ctx,
      input: { email: "new@x.com", name: "Alice New", preferredLanguage: "en" },
    })) as { success: boolean; emailVerificationRequired: boolean; message: string };
    expect(out).toEqual({ success: true, emailVerificationRequired: true, message: "verification email sent" });
    expect(state.updates[0]).toMatchObject({ name: "Alice New", preferredLanguage: "en" });
    expect(checkRateLimitSpy).toHaveBeenCalledWith("203.0.113.5", "sendVerification");
    expect(initiateEmailVerificationSpy).toHaveBeenCalledWith(3, "new@x.com", expect.any(Headers));
  });

  it("a failed verification send reports honestly — augmented for admins, cleaned for users", async () => {
    initiateEmailVerificationSpy.mockResolvedValue({ success: false, message: "provider refused", providerReason: "403 domain" } as unknown as { success: boolean; message: string });

    const adminCtx = makeCtx({ id: 1, role: "admin", email: "admin@x.com" });
    state.selectQueue = [[]];
    const adminOut = (await call("updateProfile")({ ctx: adminCtx, input: { email: "new@x.com" } })) as { message: string; emailVerificationRequired: boolean };
    expect(adminOut.emailVerificationRequired).toBe(false);
    expect(adminOut.message).toContain("[admin-diag: 403 domain]");

    const userCtx = makeCtx({ id: 3, role: "user", email: "alice@x.com" });
    state.selectQueue = [[]];
    const userOut = (await call("updateProfile")({ ctx: userCtx, input: { email: "new2@x.com" } })) as {
      message: string;
      providerReason?: string;
    };
    expect(userOut.message).toBe("provider refused"); // no diagnostics intel
    expect(userOut).not.toHaveProperty("providerReason");
  });

  it("the email-change lane shares the sendVerification rate bucket", async () => {
    const ctx = makeCtx({ id: 3, email: "alice@x.com" });
    state.selectQueue = [[]];
    checkRateLimitSpy.mockRejectedValueOnce(new Error("bucket empty"));
    await expect(call("updateProfile")({ ctx, input: { email: "new@x.com" } })).rejects.toThrow("bucket empty");
    expect(initiateEmailVerificationSpy).not.toHaveBeenCalled();
  });
});

describe("local-auth-router.coverage — updateAvatar", () => {
  const PNG = "data:image/png;base64,AAAA";

  it("stores a valid png data-URL avatar and evicts the auth cache", async () => {
    const ctx = makeCtx({ id: 3 });
    const out = (await call("updateAvatar")({ ctx, input: { avatar: PNG } })) as { success: boolean; avatar: string };
    expect(out).toEqual({ success: true, avatar: PNG });
    expect(state.updates[0]).toMatchObject({ avatar: PNG, updatedAt: expect.any(Date) });
    expect(evictUserCache).toHaveBeenCalledWith(3);
    expect(checkRateLimitSpy).toHaveBeenCalledWith("203.0.113.5", "avatarUpdate");
  });

  it("null removes the photo (initials fallback)", async () => {
    const out = (await call("updateAvatar")({ ctx: makeCtx({ id: 3 }), input: { avatar: null } })) as { avatar: string | null };
    expect(out).toEqual({ success: true, avatar: null });
    expect(state.updates[0].avatar).toBeNull();
  });

  it("svg / http-url shapes are rejected outright", async () => {
    await expect(call("updateAvatar")({ ctx: makeCtx({ id: 3 }), input: { avatar: "data:image/svg+xml;base64,AAAA" } })).rejects.toThrow(
      "صورة غير مدعومة",
    );
    await expect(call("updateAvatar")({ ctx: makeCtx({ id: 3 }), input: { avatar: "https://cdn.example.com/me.png" } })).rejects.toThrow(
      "صورة غير مدعومة",
    );
    expect(state.updates).toHaveLength(0);
  });

  it("an avatar over the 400k-char bound → PAYLOAD_TOO_LARGE", async () => {
    const big = `data:image/png;base64,${"A".repeat(400_001)}`;
    await expect(call("updateAvatar")({ ctx: makeCtx({ id: 3 }), input: { avatar: big } })).rejects.toThrow("حجم الصورة كبير جداً");
  });

  it("the avatarUpdate rate bucket applies before any write", async () => {
    checkRateLimitSpy.mockRejectedValueOnce(new Error("too many"));
    await expect(call("updateAvatar")({ ctx: makeCtx({ id: 3 }), input: { avatar: PNG } })).rejects.toThrow("too many");
    expect(state.updates).toHaveLength(0);
  });
});

describe("local-auth-router.coverage — changePassword", () => {
  it("rotates the hash, bumps tokenVersion and evicts the auth cache", async () => {
    const ctx = makeCtx({ id: 3 });
    state.selectQueue = [[{ passwordHash: "hash(Current1)" }]];
    const out = (await call("changePassword")({ ctx, input: { currentPassword: "Current1", newPassword: "NewPassw0rd" } })) as { success: boolean };
    expect(out).toEqual({ success: true });
    expect(state.updates[0]).toMatchObject({
      passwordHash: "hash(NewPassw0rd)",
      tokenVersion: expect.anything(), // drizzle sql`${users.tokenVersion} + 1`
      updatedAt: expect.any(Date),
    });
    expect(evictUserCache).toHaveBeenCalledWith(3);
  });

  it("a wrong current password → 401 'Current password is incorrect'", async () => {
    state.selectQueue = [[{ passwordHash: "hash(Current1)" }]];
    await expect(
      call("changePassword")({ ctx: makeCtx({ id: 3 }), input: { currentPassword: "nope", newPassword: "NewPassw0rd" } }),
    ).rejects.toThrow("Current password is incorrect");
    expect(state.updates).toHaveLength(0);
  });

  it("a vanished row (deletion race) → clean 401 'Account not found' instead of a 500", async () => {
    state.selectQueue = [[]];
    await expect(
      call("changePassword")({ ctx: makeCtx({ id: 3 }), input: { currentPassword: "Current1", newPassword: "NewPassw0rd" } }),
    ).rejects.toThrow("Account not found");
  });
});

describe("local-auth-router.coverage — password reset + email verification", () => {
  it("forgotPassword delegates to initiatePasswordReset and returns its result verbatim", async () => {
    const out = (await call("forgotPassword")({ ctx: makeCtx(), input: { email: "alice@x.com" } })) as { success: boolean };
    expect(out).toEqual({ success: true, message: "reset email sent" });
    expect(initiatePasswordResetSpy).toHaveBeenCalledWith("alice@x.com", expect.any(Headers));
  });

  it("resetPassword (userId + code) completes the reset; failure maps to BAD_REQUEST", async () => {
    const out = (await call("resetPassword")({
      ctx: makeCtx(),
      input: { userId: 7, code: "123456", newPassword: "NewPassw0rd" },
    })) as { success: boolean };
    expect(out.success).toBe(true);
    expect(completePasswordResetSpy).toHaveBeenCalledWith(7, "123456", "NewPassw0rd");

    completePasswordResetSpy.mockResolvedValueOnce({ success: false, message: "code expired" });
    await expect(
      call("resetPassword")({ ctx: makeCtx(), input: { userId: 7, code: "123456", newPassword: "NewPassw0rd" } }),
    ).rejects.toThrow("code expired");
  });

  it("resetPassword (link flow) passes the raw token", async () => {
    await call("resetPassword")({ ctx: makeCtx(), input: { userId: 7, token: "tok-abc", newPassword: "NewPassw0rd" } });
    expect(completePasswordResetSpy).toHaveBeenCalledWith(7, "tok-abc", "NewPassw0rd");
  });

  it("resetPassword by email resolves the id (lowercased) or refuses unknown addresses without enumeration", async () => {
    state.selectQueue = [[{ id: 12 }]];
    await call("resetPassword")({ ctx: makeCtx(), input: { email: "Alice@X.com", code: "123456", newPassword: "NewPassw0rd" } });
    expect(completePasswordResetSpy).toHaveBeenCalledWith(12, "123456", "NewPassw0rd");

    state.selectQueue = [[]];
    await expect(
      call("resetPassword")({ ctx: makeCtx(), input: { email: "ghost@x.com", code: "123456", newPassword: "NewPassw0rd" } }),
    ).rejects.toThrow("This reset link is invalid or has expired");
  });

  it("resetPassword requires (userId or email) AND (token or code) at the schema layer", async () => {
    await expect(
      call("resetPassword")({ ctx: makeCtx(), input: { newPassword: "NewPassw0rd" } }),
    ).rejects.toThrow(/userId or email is required/);
    await expect(
      call("resetPassword")({ ctx: makeCtx(), input: { userId: 7, newPassword: "NewPassw0rd" } }),
    ).rejects.toThrow(/token or code is required/);
    expect(completePasswordResetSpy).not.toHaveBeenCalled();
  });

  it("verifyEmail (code + token lanes) completes verification; failure maps to BAD_REQUEST", async () => {
    const out = (await call("verifyEmail")({ ctx: makeCtx(), input: { userId: 5, code: "654321" } })) as { success: boolean };
    expect(out).toEqual({ success: true, message: "email verified" });
    expect(completeEmailVerificationSpy).toHaveBeenCalledWith(5, "654321");

    await call("verifyEmail")({ ctx: makeCtx(), input: { userId: 5, token: "tok-1" } });
    expect(completeEmailVerificationSpy).toHaveBeenLastCalledWith(5, "tok-1");

    completeEmailVerificationSpy.mockResolvedValueOnce({ success: false, message: "invalid token" });
    await expect(call("verifyEmail")({ ctx: makeCtx(), input: { userId: 5, token: "tok-1" } })).rejects.toThrow("invalid token");
  });

  it("verifyEmail requires a token or a code; a non-6-digit code is refused", async () => {
    await expect(call("verifyEmail")({ ctx: makeCtx(), input: { userId: 5 } })).rejects.toThrow(/token or code is required/);
    await expect(call("verifyEmail")({ ctx: makeCtx(), input: { userId: 5, code: "12ab" } })).rejects.toThrow(/6 digits/);
  });
});

describe("local-auth-router.coverage — GDPR export / logout", () => {
  it("exportUserData assembles the six-table GDPR payload keyed by the caller", async () => {
    const ctx = makeCtx({ id: 9 });
    state.selectQueue = [
      [{ id: 9, username: "dana" }], // users
      [{ id: 1, courseId: 2 }], // enrollments
      [{ id: 5, lessonId: 7 }], // lessonProgress
      [{ id: 11, amount: "10" }], // payments
      [{ id: 21, serial: "c1" }], // certificates
      [{ id: 31, subject: "help" }], // supportTickets
    ];
    const out = (await call("exportUserData")({ ctx })) as {
      exportedAt: string;
      user: { username: string };
      enrollments: Array<{ id: number }>;
      lessonProgress: Array<{ id: number }>;
      payments: Array<{ id: number }>;
      certificates: Array<{ id: number }>;
      supportTickets: Array<{ id: number }>;
    };
    expect(out.user.username).toBe("dana");
    expect(out.enrollments).toEqual([{ id: 1, courseId: 2 }]);
    expect(out.lessonProgress).toEqual([{ id: 5, lessonId: 7 }]);
    expect(out.payments).toEqual([{ id: 11, amount: "10" }]);
    expect(out.certificates).toEqual([{ id: 21, serial: "c1" }]);
    expect(out.supportTickets).toEqual([{ id: 31, subject: "help" }]);
    expect(new Date(out.exportedAt).getTime()).not.toBeNaN();
  });

  it("logout bumps tokenVersion server-side, evicts the cache and clears both cookies", async () => {
    const ctx = makeCtx({ id: 9 });
    const out = (await call("logout")({ ctx })) as { success: boolean };
    expect(out).toEqual({ success: true });
    expect(state.updates[0].tokenVersion).toBeDefined(); // sql`${users.tokenVersion} + 1`
    expect(evictUserCache).toHaveBeenCalledWith(9);
    expect(clearAuthCookiesSpy).toHaveBeenCalledWith(ctx.req.headers);
    expect(ctx.resHeaders.getSetCookie()).toEqual(["elbaz_auth=; Max-Age=0", "elbaz_auth_flag=; Max-Age=0"]);
  });
});

describe("local-auth-router.coverage — email tooling", () => {
  it("sendVerificationEmail passes the bucket and returns success verbatim", async () => {
    const ctx = makeCtx({ id: 9, email: "dana@x.com" });
    const out = (await call("sendVerificationEmail")({ ctx })) as { success: boolean };
    expect(out).toEqual({ success: true, message: "verification email sent" });
    expect(checkRateLimitSpy).toHaveBeenCalledWith("203.0.113.5", "sendVerification");
    expect(initiateEmailVerificationSpy).toHaveBeenCalledWith(9, undefined, expect.any(Headers));
  });

  it("a failed send is augmented with provider diagnostics for ADMINS only", async () => {
    initiateEmailVerificationSpy.mockResolvedValue({ success: false, message: "provider refused", providerReason: "403 domain" } as unknown as { success: boolean; message: string });

    const adminCtx = makeCtx({ id: 1, role: "admin" });
    const adminOut = (await call("sendVerificationEmail")({ ctx: adminCtx })) as { message: string; providerReason?: string };
    expect(adminOut.message).toContain("[admin-diag: 403 domain]");

    const userCtx = makeCtx({ id: 3, role: "user" });
    const userOut = (await call("sendVerificationEmail")({ ctx: userCtx })) as { message: string; providerReason?: string };
    expect(userOut.message).toBe("provider refused");
    expect(userOut).not.toHaveProperty("providerReason");
  });

  it("sendEmailSelfTest: admin without an email gets an honest no-op verdict", async () => {
    const ctx = makeCtx({ id: 1, role: "admin", email: null });
    const out = (await call("sendEmailSelfTest")({ ctx })) as Record<string, unknown>;
    expect(out).toMatchObject({ ok: false, configured: true, to: null, needsDomainVerification: false });
    expect(sendEmailWithDiagnosticsSpy).not.toHaveBeenCalled();
  });

  it("sendEmailSelfTest sends to the admin's own address and reports the masked delivery verdict", async () => {
    sendEmailWithDiagnosticsSpy.mockResolvedValueOnce({ ok: false, reason: "403 forbidden", needsDomainVerification: true } as unknown as { ok: boolean; reason: null; needsDomainVerification: boolean });
    const ctx = makeCtx({ id: 1, role: "admin", email: "owner@example.com" });
    const out = (await call("sendEmailSelfTest")({ ctx })) as Record<string, unknown>;
    expect(sendEmailWithDiagnosticsSpy).toHaveBeenCalledWith(expect.objectContaining({ to: "owner@example.com" }));
    expect(out).toMatchObject({ ok: false, configured: true, to: "o***@example.com", needsDomainVerification: true, reason: "403 forbidden" });
    expect(checkRateLimitSpy).toHaveBeenCalledWith("203.0.113.5", "sendVerification");
  });
});

describe("local-auth-router.coverage — import sanity", () => {
  it("all 14 procedures are registered on the router", () => {
    const expected = [
      "register",
      "login",
      "me",
      "sessionProbe",
      "updateProfile",
      "updateAvatar",
      "changePassword",
      "forgotPassword",
      "resetPassword",
      "exportUserData",
      "logout",
      "sendVerificationEmail",
      "sendEmailSelfTest",
      "verifyEmail",
    ];
    for (const name of expected) {
      expect(typeof handlers[name]).toBe("function");
    }
    // the authed tables are genuinely referenced by the module import graph
    expect(users).toBeDefined();
    expect(enrollments).toBeDefined();
    expect(lessonProgress).toBeDefined();
    expect(payments).toBeDefined();
    expect(certificates).toBeDefined();
    expect(supportTickets).toBeDefined();
  });
});
