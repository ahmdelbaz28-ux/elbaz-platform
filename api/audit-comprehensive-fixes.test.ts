import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseBackupCodes } from "./twofa-router.js";

function readRepoFile(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(`../${relPath}`, import.meta.url)), "utf8");
}

describe("2FA backup-code JSON compatibility", () => {
  it("parses native JSON string arrays from MySQL JSON columns", () => {
    expect(parseBackupCodes(["h1", "h2"])).toEqual(["h1", "h2"]);
  });

  it("parses legacy single-encoded and double-encoded JSON string scalars", () => {
    expect(parseBackupCodes('["h1","h2"]')).toEqual(["h1", "h2"]);
    expect(parseBackupCodes(JSON.stringify('["h3","h4"]'))).toEqual(["h3", "h4"]);
  });

  it("rejects malformed or non-array payloads safely", () => {
    expect(parseBackupCodes(null)).toEqual([]);
    expect(parseBackupCodes(undefined)).toEqual([]);
    expect(parseBackupCodes("{bad")).toEqual([]);
    expect(parseBackupCodes({ a: 1 })).toEqual([]);
    expect(parseBackupCodes(["ok", 123, "", null])).toEqual(["ok"]);
  });
});

describe("comprehensive audit regression guards", () => {
  it("twofa-router stores native arrays, rate-limits, and revokes sessions on disable", () => {
    const src = readRepoFile("api/twofa-router.ts");
    expect(src).not.toContain("totpBackupCodes: JSON.stringify(backupCodesHashed)");
    expect(src).toContain("enforceTwoFaRateLimit(");
    expect(src).toContain("evictUserAuthCache(ctx.user.id)");
    expect(src).toContain("tokenVersion: sql`${users.tokenVersion} + 1`");
  });

  it("payment-router unwraps Drizzle cause chain for ER_DUP_ENTRY and checks effectiveIsFree", () => {
    const src = readRepoFile("api/payment-router.ts");
    expect(src).toContain("isDuplicateEntryError(err)");
    expect(src).toContain("resolveCheckoutAmount(");
    expect(src).toContain("if (effectiveIsFree)");
    expect(src).toContain("recordPromoUsageTx(tx, appliedPromoCodeId");
  });

  it("paymob-webhook locks row FOR UPDATE and maps voided payments cleanly", () => {
    const src = readRepoFile("api/paymob-webhook.ts");
    expect(src).toContain('.for("update")');
    expect(src).toContain('isVoided ? "voided"');
  });

  it("promo-router guards JSON parsing and scopes paymentId update by userId", () => {
    const src = readRepoFile("api/promo-router.ts");
    expect(src).toContain("and(eq(payments.id, params.paymentId), eq(payments.userId, params.userId))");
    expect(src).toContain("body = await c.req.json();");
  });

  it("google-auth-router requires numeric finite exp and normalizes email lowercase", () => {
    const src = readRepoFile("api/google-auth-router.ts");
    expect(src).toContain('typeof payload.exp !== "number" || !Number.isFinite(payload.exp)');
    expect(src).toContain(".trim().toLowerCase()");
  });

  it("review-router uses AVG aggregation and admin routers invalidate caches", () => {
    const reviewSrc = readRepoFile("api/review-router.ts");
    expect(reviewSrc).toContain("COALESCE(AVG(");

    const coursesSrc = readRepoFile("api/admin-courses.ts");
    expect(coursesSrc).toContain("invalidateCourseCache()");
    expect(coursesSrc).toContain("withTransaction(");
    expect(coursesSrc).toContain("price: z.number().min(0).optional()");

    const settingsSrc = readRepoFile("api/settings-router.ts");
    expect(settingsSrc).toContain('val.startsWith("/") && !val.startsWith("//")');
    const invalidations = settingsSrc.match(/await invalidateSettingsCache\(\)/g) ?? [];
    expect(invalidations.length).toBeGreaterThanOrEqual(5);

    const promoAdminSrc = readRepoFile("api/promo-tsrp-router.ts");
    expect(promoAdminSrc).toContain("v.discount <= 100");
    expect(promoAdminSrc).toContain("normalizedCode = input.code.trim().toUpperCase()");
  });

  it("Admin.tsx preserves bilingual contentEn, fixes Theme/Promotion schemas, and avoids nested <main>", () => {
    const adminSrc = readRepoFile("src/pages/Admin.tsx");
    const jsxOnly = adminSrc.replaceAll(/\/\*[\s\S]*?\*\//g, "");
    expect(adminSrc).toContain("contentEn");
    expect(adminSrc).toContain("slugifyThemeName(");
    expect(adminSrc).toContain("bgGradientFrom");
    expect(adminSrc).toContain("optionsEn.length");
    expect(jsxOnly).not.toMatch(/<main[\s>]/);
  });
});
