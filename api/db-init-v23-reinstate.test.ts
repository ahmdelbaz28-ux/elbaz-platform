import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * REGRESSION GUARD — v23 owner-account reinstatement (owner directive
 * 2026-12-09).
 *
 * The owner's personal account (id=5, AHMDELBAZ28@GMAIL.COM) was swept into
 * the 2026-12-01 bulk test-account rejection and `decideApproval` treats
 * 'rejected' as terminal, so the reinstatement is a boot ledger migration.
 * The migration function is offline-testable with a fake conn:
 *
 * 1. The UPDATE must be pinned to id=5 AND the exact stored email AND
 *    role<>'admin' AND approvalStatus='rejected' — no other row can ever
 *    match, and a decided row is never re-written (exactly-once).
 * 2. The write must replay decideApproval's APPROVE semantics: the decision
 *    stamps AND the email-provenance stamps (emailVerifiedAt COALESCE +
 *    source 'approval'), WITHOUT the reject-only tokenVersion bump.
 * 3. The step must be wired into the MIGRATIONS ledger (v16→v22+ ordering,
 *    runMigrations-owned isolation/timing).
 */
const src = (p: string) => readFileSync(fileURLToPath(new URL(`./${p}`, import.meta.url)), "utf-8");

const dbInitSource = src("./lib/db-init.ts");

describe("v23 owner-account reinstatement migration", () => {
  it("is wired into the MIGRATIONS ledger as an id'd step", () => {
    expect(dbInitSource).toContain('id: "v23-owner-reinstatement"');
    expect(dbInitSource).toContain("await migrateV23OwnerReinstatement(c);");
    // ledger ordering: v22 (email delivery ledger) precedes v23
    const v22 = dbInitSource.indexOf('id: "v22-email-delivery-log"');
    const v23 = dbInitSource.indexOf('id: "v23-owner-reinstatement"');
    expect(v22).toBeGreaterThan(-1);
    expect(v23).toBeGreaterThan(v22);
  });

  it("pins the UPDATE to the exact owner row (id + email + non-admin + rejected-only)", async () => {
    const executed: string[] = [];
    const conn = { execute: vi.fn(), query: vi.fn(async (sql: string) => { executed.push(sql); return [{ affectedRows: 1 }, []]; }) };
    const n = await migrateV23OwnerReinstatement(conn as unknown as Parameters<typeof migrateV23OwnerReinstatement>[0]);
    expect(n).toBe(1);
    const sql = executed[0];
    expect(sql).toContain("`id` = 5");
    expect(sql).toContain("`email` = 'AHMDELBAZ28@GMAIL.COM'");
    expect(sql).toContain("`role` <> 'admin'");
    expect(sql).toContain("`approvalStatus` = 'rejected'");
  });

  it("replays decideApproval's approve write semantics (no tokenVersion bump)", async () => {
    const executed: string[] = [];
    const conn = { execute: vi.fn(), query: vi.fn(async (sql: string) => { executed.push(sql); return [{ affectedRows: 1 }, []]; }) };
    await migrateV23OwnerReinstatement(conn as unknown as Parameters<typeof migrateV23OwnerReinstatement>[0]);
    const sql = executed[0];
    expect(sql).toContain("`approvalStatus` = 'approved'");
    expect(sql).toContain("`approvalDecidedAt` = NOW()");
    expect(sql).toContain("`approvalDecidedByUserId` = 6");
    // email-provenance stamps mirror decideApproval's approve branch
    expect(sql).toContain("`emailVerifiedAt` = COALESCE(`emailVerifiedAt`, NOW())");
    expect(sql).toContain("`emailVerificationSource` = COALESCE(`emailVerificationSource`, 'approval')");
    // approve NEVER bumps tokenVersion (reject-only semantics)
    expect(sql).not.toContain("tokenVersion");
  });

  it("surfaces the exactly-once verified path (0 rows = already decided)", async () => {
    const conn = { execute: vi.fn(), query: vi.fn(async () => [{ affectedRows: 0 }, []]) };
    const n = await migrateV23OwnerReinstatement(conn as unknown as Parameters<typeof migrateV23OwnerReinstatement>[0]);
    expect(n).toBe(0);
  });

  it("propagates driver errors — runMigrations owns per-step isolation", async () => {
    const conn = { execute: vi.fn(), query: vi.fn(async () => { throw new Error("db gone"); }) };
    await expect(
      migrateV23OwnerReinstatement(conn as unknown as Parameters<typeof migrateV23OwnerReinstatement>[0]),
    ).rejects.toThrow("db gone");
  });
});

import { migrateV23OwnerReinstatement } from "./lib/db-init.js";
