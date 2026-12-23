/**
 * COVERAGE SUITE — api/lib/env.ts (Task 4-f, wave F).
 *
 * env.ts validates AT IMPORT TIME, so every test loads a fresh module registry
 * (vi.resetModules + dynamic import) against a scrubbed process.env, with
 * dotenv disabled and the logger mocked (the fresh logger instance is returned
 * by the loader so assertions bind the same instance the module grabbed).
 * Pins:
 *   • required-var failures reject the import (ZodError) outside production,
 *   • the full default matrix (PORT coerce, JWT TTLs, FRONTEND_URL, limits,
 *     RESEND_FROM_EMAIL fallback, NODE_ENV/isProduction),
 *   • HF-Spaces alias fallbacks (R2_BUCKET, GITHUB_WEBHOOK_SECRET, CLARITY_ID)
 *     including never-overwrite precedence,
 *   • the RESEND_FROM_EMAIL display-name unwrap + validity transform matrix,
 *   • production invalid env → per-issue logger.error + process.exit(1),
 *     production valid env → isProduction true without exit,
 *   • getActiveFrontendUrl host allowlist (FRONTEND_URL/CORS_ORIGINS incl.
 *     non-URL origins, HF_SPACE_HOST, fail-safe to FRONTEND_URL),
 *   • getPublicEnvKeys wire shape.
 * Only dummy values are used — never real secrets.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("dotenv/config", () => ({}));
vi.mock("./logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const REQUIRED = {
  DATABASE_URL: "mysql2://user:pw@db.test:3306/app",
  APP_SECRET: "0123456789abcdef0123456789abcdef",
  GOOGLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com",
} as const;

const SCRUB = [
  "NODE_ENV", "DATABASE_URL", "DATABASE_SSL_CERT", "DATABASE_SSL_KEY", "DATABASE_SSL_CA",
  "APP_SECRET", "JWT_ACCESS_EXPIRY", "JWT_REFRESH_EXPIRY", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY", "R2_BUCKET_NAME", "R2_BUCKET", "R2_ENDPOINT", "R2_PUBLIC_URL",
  "PAYMOB_SECRET_KEY", "PAYMOB_PUBLIC_KEY", "PAYMOB_HMAC_SECRET", "PAYMOB_INTEGRATION_CARD",
  "PAYMOB_INTEGRATION_WALLET", "PAYMOB_API_KEY", "PAYMOB_INTEGRATION_ID", "PAYMOB_IFRAME_ID",
  "PAYMOB_WEBHOOK_SECRET", "PAYMOB_WEBHOOK_URL", "PAYMOB_BASE_URL", "KILOCODE_API_KEY",
  "NVIDIA_API_KEY", "BYNARA_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY", "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET", "GOOGLE_OAUTH_REDIRECT_URI", "RESEND_API_KEY", "RESEND_FROM_EMAIL",
  "ADMIN_PASSWORD", "ADMIN_RECOVERY", "SENTRY_DSN", "CLARITY_PROJECT_ID", "CLARITY_ID",
  "FRONTEND_URL", "CORS_ORIGINS", "ADMIN_ALERT_EMAIL", "APPROVAL_ACTION_BASE_URL", "REDIS_URL",
  "RATE_LIMIT_WINDOW_MS", "RATE_LIMIT_MAX_REQUESTS", "WATERMARK_SECRET", "WEBHOOK_SECRET",
  "GITHUB_WEBHOOK_SECRET", "EMAIL_PROVIDER", "EDGE_ORIGIN_SECRET", "BACKUP_TOKEN", "HF_SPACE_HOST",
  "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID",
  "TELEGRAM_BOT_POLLING", "TELEGRAM_DM_MODE", "TELEGRAM_GROUP_WELCOME", "TELEGRAM_ADMIN_CHAT_ID",
] as const;

const snapshot = { ...process.env };
let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetModules();
  exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as unknown as typeof process.exit);
});

afterEach(() => {
  exitSpy.mockRestore();
  for (const key of Object.keys(process.env)) {
    if (!(key in snapshot)) delete process.env[key];
    else if (process.env[key] !== snapshot[key]) process.env[key] = snapshot[key];
  }
});

interface LoggerLike {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
}
interface EnvModule {
  env: Record<string, unknown> & { isProduction: boolean };
  getActiveFrontendUrl: (currentRequestUrl?: string) => string;
  getPublicEnvKeys: () => Record<string, string>;
  logger: LoggerLike;
}

async function loadEnv(overrides: Record<string, string | undefined> = {}): Promise<EnvModule> {
  vi.resetModules(); // a fresh registry per load — several tests load the module twice
  for (const key of SCRUB) delete process.env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const mod = (await import("./env.js")) as unknown as EnvModule;
  // after resetModules the mocked logger is a FRESH instance — bind the same one env.ts uses
  const { logger } = (await import("./logger.js")) as unknown as { logger: LoggerLike };
  return { ...mod, logger };
}

describe("env.coverage — validation failures (non-production)", () => {
  it("missing DATABASE_URL rejects the module import with a ZodError", async () => {
    await expect(loadEnv({ ...REQUIRED, DATABASE_URL: undefined })).rejects.toMatchObject({ name: "ZodError" });
  });

  it("an APP_SECRET shorter than 32 chars rejects the module import with a ZodError", async () => {
    await expect(loadEnv({ ...REQUIRED, APP_SECRET: "too-short" })).rejects.toMatchObject({ name: "ZodError" });
  });

  it("a missing GOOGLE_CLIENT_ID rejects the module import with a ZodError", async () => {
    await expect(loadEnv({ ...REQUIRED, GOOGLE_CLIENT_ID: undefined })).rejects.toMatchObject({ name: "ZodError" });
  });
});

describe("env.coverage — defaults + coercion", () => {
  it("with only the required vars set, every schema default lands (non-production lane)", async () => {
    const mod = await loadEnv({ ...REQUIRED });
    expect(mod.env.isProduction).toBe(false);
    expect(mod.env.NODE_ENV).toBe("development");
    expect(mod.env.PORT).toBe(7860);
    expect(mod.env.HOST).toBe("0.0.0.0");
    expect(mod.env.JWT_ACCESS_EXPIRY).toBe("7d");
    expect(mod.env.JWT_REFRESH_EXPIRY).toBe("30d");
    expect(mod.env.FRONTEND_URL).toBe("https://ahmedelbaz.qzz.io");
    expect(mod.env.PAYMOB_BASE_URL).toBe("https://accept.paymob.com");
    expect(mod.env.VAPID_SUBJECT).toBe("mailto:ahmedetap@ahmedelbaz.qzz.io");
    expect(mod.env.EMAIL_PROVIDER).toBe("console");
    expect(mod.env.RATE_LIMIT_WINDOW_MS).toBe(60000);
    expect(mod.env.RATE_LIMIT_MAX_REQUESTS).toBe(300);
    expect(mod.env.RESEND_FROM_EMAIL).toBe("ahmedetap@ahmedelbaz.qzz.io");
  });

  it("numeric coercion (PORT '9000' → 9000) and the HF-Spaces alias fallbacks apply; explicit values are never overwritten", async () => {
    const mod = await loadEnv({
      ...REQUIRED,
      PORT: "9000",
      R2_BUCKET: "alias-bucket",
      GITHUB_WEBHOOK_SECRET: "gwh-secret",
      CLARITY_ID: "cl-1",
    });
    expect(mod.env.PORT).toBe(9000);
    expect(mod.env.R2_BUCKET_NAME).toBe("alias-bucket");
    expect(mod.env.WEBHOOK_SECRET).toBe("gwh-secret");
    expect(mod.env.CLARITY_PROJECT_ID).toBe("cl-1");

    const mod2 = await loadEnv({
      ...REQUIRED,
      R2_BUCKET_NAME: "real-bucket",
      R2_BUCKET: "alias-bucket",
      WEBHOOK_SECRET: "real-wh",
      GITHUB_WEBHOOK_SECRET: "alias-wh",
      CLARITY_PROJECT_ID: "real-cl",
      CLARITY_ID: "alias-cl",
    });
    expect(mod2.env.R2_BUCKET_NAME).toBe("real-bucket");
    expect(mod2.env.WEBHOOK_SECRET).toBe("real-wh");
    expect(mod2.env.CLARITY_PROJECT_ID).toBe("real-cl");
  });
});

describe("env.coverage — RESEND_FROM_EMAIL transform", () => {
  it("unwraps display-name headers, trims whitespace, and falls back for invalid shapes", async () => {
    const cases: Array<[string, string]> = [
      ["Ahmed Elbaz <alerts@x.example>", "alerts@x.example"], // angled display-name unwrap
      ["  spaced@ok.example  ", "spaced@ok.example"], // trimmed candidate stays valid
      ["valid@ok.example", "valid@ok.example"], // untouched
      ["not-an-email", "ahmedetap@ahmedelbaz.qzz.io"], // no @ → fallback
      ["a@@double.example", "ahmedetap@ahmedelbaz.qzz.io"], // two @ → fallback
      ["@leading.example", "ahmedetap@ahmedelbaz.qzz.io"], // local part empty (at === 0) → fallback
      ["a@single-label", "ahmedetap@ahmedelbaz.qzz.io"], // single domain label → fallback
      ["has space@x.example", "ahmedetap@ahmedelbaz.qzz.io"], // whitespace → fallback
      ["<>", "ahmedetap@ahmedelbaz.qzz.io"], // empty angled address → fallback
    ];
    for (const [input, expected] of cases) {
      const mod = await loadEnv({ ...REQUIRED, RESEND_FROM_EMAIL: input });
      expect(mod.env.RESEND_FROM_EMAIL).toBe(expected);
    }
  });
});

describe("env.coverage — production lane", () => {
  it("invalid production env logs every issue and calls process.exit(1)", async () => {
    const mod = await loadEnv({
      ...REQUIRED,
      NODE_ENV: "production",
      DATABASE_URL: undefined,
      APP_SECRET: "too-short",
    });
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mod.logger.error).toHaveBeenCalledWith(
      "FATAL: Environment validation failed in production — missing or invalid variables",
    );
    expect(mod.logger.error).toHaveBeenCalledWith(expect.stringContaining("DATABASE_URL"));
    expect(mod.logger.error).toHaveBeenCalledWith(expect.stringContaining("APP_SECRET"));
    expect(mod.logger.error).toHaveBeenCalledWith(
      "Action required: Add the missing keys as Secrets in your hosting platform.",
    );
  });

  it("a fully valid production env parses with isProduction true and never exits", async () => {
    const mod = await loadEnv({ ...REQUIRED, NODE_ENV: "production" });
    expect(mod.env.isProduction).toBe(true);
    expect(exitSpy).not.toHaveBeenCalled();
  });
});

describe("env.coverage — getActiveFrontendUrl host allowlist", () => {
  it("accepts only operator-owned hosts and fails safe to FRONTEND_URL otherwise", async () => {
    const mod = await loadEnv({
      ...REQUIRED,
      FRONTEND_URL: "https://main.example.com",
      CORS_ORIGINS: "https://a.example.com, c.example.com/path , , https://b.example.com/",
      HF_SPACE_HOST: "space.hf.space",
    });
    expect(mod.getActiveFrontendUrl()).toBe("https://main.example.com"); // no request URL → configured base
    expect(mod.getActiveFrontendUrl("https://main.example.com/course/x?y=1")).toBe("https://main.example.com");
    expect(mod.getActiveFrontendUrl("https://a.example.com/x")).toBe("https://a.example.com"); // CORS entry (URL form)
    expect(mod.getActiveFrontendUrl("https://b.example.com/x")).toBe("https://b.example.com"); // URL with trailing slash
    expect(mod.getActiveFrontendUrl("https://c.example.com/x")).toBe("https://c.example.com"); // non-URL CORS entry → strip branch
    expect(mod.getActiveFrontendUrl("https://space.hf.space/j")).toBe("https://space.hf.space"); // HF_SPACE_HOST allowlist
    expect(mod.getActiveFrontendUrl("https://evil.example.com/x")).toBe("https://main.example.com"); // untrusted host fails safe
    expect(mod.getActiveFrontendUrl("::not-a-url::")).toBe("https://main.example.com"); // invalid URL → catch branch

    // whitespace-only HF_SPACE_HOST is ignored (read live from process.env)
    process.env.HF_SPACE_HOST = "   ";
    expect(mod.getActiveFrontendUrl("https://space.hf.space/j")).toBe("https://main.example.com");
  });
});

describe("env.coverage — getPublicEnvKeys", () => {
  it("returns the whitelisted public wire shape with empty-string fallbacks", async () => {
    const mod = await loadEnv({ ...REQUIRED, CLARITY_PROJECT_ID: "cl-9" });
    expect(mod.getPublicEnvKeys()).toEqual({
      NODE_ENV: "development",
      FRONTEND_URL: "https://ahmedelbaz.qzz.io",
      CLARITY_PROJECT_ID: "cl-9",
      GOOGLE_CLIENT_ID: REQUIRED.GOOGLE_CLIENT_ID,
    });
    const mod2 = await loadEnv({ ...REQUIRED });
    expect(mod2.getPublicEnvKeys().CLARITY_PROJECT_ID).toBe("");
  });
});
