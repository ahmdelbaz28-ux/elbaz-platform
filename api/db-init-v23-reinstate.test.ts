import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * REGRESSION GUARD — v23 owner-account reinstatement (owner directive
 * 2026-12-09).
 *
 * The owner's personal account (id=5, AHMDELBAZ28@GMAIL.COM) was swept into
 * the 2026-12-01 bulk test-account rejection and `decideApproval` treats
 * 'rejected' as terminal, so the reinstatement is a boot migration. A unit
 * test cannot invoke it without a live MySQL row, so the SOURCE is pinned
 * (same pattern as audit-run1-fixes.test.ts / security-audit-cfskill-run2):
 *
 * 1. The UPDATE must be pinned to id=5 AND the exact stored email AND
 *    role<>'admin' AND approvalStatus='rejected' — no other row can ever
 *    match, and a decided row is never re-written (exactly-once).
 * 2. The write must replay decideApproval's APPROVE semantics: the decision
 *    stamps AND the email-provenance stamps (emailVerifiedAt COALESCE +
 *    source 'approval'), WITHOUT the reject-only tokenVersion bump.
 * 3. Both log branches exist (flip + verified) so the boot outcome is
 *    observable either way.
 */
const src = (p: string) => readFileSync(fileURLToPath(new URL(`./${p}`, import.meta.url)), "utf-8");

describe("v23 owner-account reinstatement migration", () => {
  const dbInitSource = src("./lib/db-init.ts");

  it("is present, idempotent, and pinned to the exact owner row", () => {
    const block = dbInitSource.match(
      /v23 data repair: reinstate the owner's personal account[\s\S]*?logger\.warn\("\[DB\] v23 owner-account reinstatement warning/,
    );
    expect(block).not.toBeNull();
    const v23 = block![0];
    // Pin: id AND email AND non-admin AND rejected-only guard
    expect(v23).toContain("`id` = 5");
    expect(v23).toContain("`email` = 'AHMDELBAZ28@GMAIL.COM'");
    expect(v23).toContain("`role` <> 'admin'");
    expect(v23).toContain("`approvalStatus` = 'rejected'");
  });

  it("replays decideApproval's approve write semantics (no tokenVersion bump)", () => {
    const v23 = dbInitSource.match(/v23 data repair: reinstate[\s\S]*?reinstatement warning/)! [0];
    expect(v23).toContain("`approvalStatus` = 'approved'");
    expect(v23).toContain("`approvalDecidedAt` = NOW()");
    expect(v23).toContain("`approvalDecidedByUserId` = 6");
    // email-provenance stamps mirror decideApproval's approve branch
    expect(v23).toContain("`emailVerifiedAt` = COALESCE(`emailVerifiedAt`, NOW())");
    expect(v23).toContain("`emailVerificationSource` = COALESCE(`emailVerificationSource`, 'approval')");
    // approve NEVER bumps tokenVersion (reject-only semantics) — assert the
    // SQL statement itself (the explanatory comment mentions the word)
    const sql = v23.match(/const \[reinstate\] = await conn\.query\([\s\S]*?\);/)![0];
    expect(sql).not.toContain("tokenVersion");
  });

  it("logs both outcomes (flip + verified) for boot observability", () => {
    expect(dbInitSource).toContain('[DB] v23 owner-account reinstatement: ${reinstated} row(s) rejected -> approved');
    expect(dbInitSource).toContain("[DB] v23 owner-account reinstatement verified");
    expect(dbInitSource).toContain("[DB] v23 owner-account reinstatement warning");
  });
});
