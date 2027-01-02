/**
 * OFFLINE FAKE-CONN CONTRACT — owner-commissioned technical article seeds
 * (api/lib/db-init.ts → seedOwnerCommissionedArticles, 2026-12-31).
 *
 * 1. INSERT-if-missing: every seed whose slug is absent is inserted PUBLISHED
 *    (isPublished 1, publishedAt NOW(), sortOrder 1) so it is readable by the
 *    public on the very next request — no dashboard step.
 * 2. An existing row is NEVER updated — admin dashboard edits win after the
 *    first seed.
 * 3. Parameterized: the Arabic body never enters the SQL text.
 * 4. Tolerate-and-continue: a failing seed warns and its sibling still lands
 *    (a seed failure must never block boot).
 * 5. Wired into EVERY boot path (fresh AND existing databases).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

// the imported env module is validated at import time — keep the mock the sole source
vi.hoisted(() => {
  for (const k of ["KILOCODE_API_KEY", "NVIDIA_API_KEY", "OPENROUTER_API_KEY", "CHATBOT_API_KEY", "BYNARA_API_KEY"]) {
    delete process.env[k];
  }
});

vi.mock("./lib/env.js", () => ({
  env: {
    APP_SECRET: "x".repeat(40),
    isProduction: false,
    KILOCODE_API_KEY: "",
    NVIDIA_API_KEY: "",
    BYNARA_API_KEY: "",
    OPENROUTER_API_KEY: "",
    GROQ_API_KEY: "sk-env-groq-99",
  },
}));

import { SEEDED_ARTICLES, seedOwnerCommissionedArticles } from "./lib/db-init";

const dbInitSource = readFileSync(fileURLToPath(new URL("./lib/db-init.ts", import.meta.url)), "utf-8");

/** mysql2-shaped fake: execute() resolves to a [rows, fieldPackets] tuple. */
function fakeConn(existingSlugs: string[] = [], failingSlugs: string[] = []) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const conn = {
    async execute(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id FROM articles")) {
        const slug = String(params[0]);
        if (failingSlugs.includes(slug)) throw new Error("articles table unavailable");
        return [existingSlugs.includes(slug) ? [{ id: 1 }] : [], []];
      }
      return [{ affectedRows: 1 }, []];
    },
  };
  return { conn: conn as unknown as Parameters<typeof seedOwnerCommissionedArticles>[0], calls };
}

const inserts = (calls: { sql: string; params: unknown[] }[]) => calls.filter((c) => c.sql.includes("INSERT INTO articles"));

describe("owner-commissioned article seeds", () => {
  it("carries the three published technical articles as repository content (newest last)", () => {
    expect(SEEDED_ARTICLES.map((a) => a.slug)).toEqual([
      "etap-load-flow-convergence",
      "etap-short-circuit-iec-60909-vs-ieee-c37",
      "etap-protective-device-coordination-tcc-guide",
    ]);
  });

  it("inserts every missing seed as PUBLISHED with parameterized values", async () => {
    const { conn, calls } = fakeConn();
    await seedOwnerCommissionedArticles(conn);
    const inserted = inserts(calls);
    expect(inserted).toHaveLength(SEEDED_ARTICLES.length);
    for (const [i, a] of SEEDED_ARTICLES.entries()) {
      const { sql, params } = inserted[i];
      // published immediately + ordered — the owner's "publish → instantly readable" contract
      expect(sql).toMatch(/isPublished,\s*publishedAt,\s*readMinutes,\s*sortOrder\)\s*VALUES\s*\(\?[^)]*1,\s*NOW\(\),\s*\?,\s*1\)/);
      expect(params).toEqual([
        a.slug, a.titleAr, a.titleEn, a.excerptAr, a.excerptEn, a.contentAr,
        a.coverImage, a.category, a.tags, a.authorName, a.readMinutes,
      ]);
      // the Arabic body travels as a bound parameter — never inside the SQL text
      expect(sql).not.toContain(a.titleAr.split(" ")[0]);
      expect(sql.match(/\?/g)?.length).toBe(11);
    }
  });

  it("never touches a row that already exists (dashboard edits win)", async () => {
    const [first, ...rest] = SEEDED_ARTICLES;
    const { conn, calls } = fakeConn([first.slug]);
    await seedOwnerCommissionedArticles(conn);
    const inserted = inserts(calls);
    expect(inserted.map((c) => c.params[0])).toEqual(rest.map((a) => a.slug));
    // every slug was probed — only the missing ones were inserted
    expect(calls.filter((c) => c.sql.includes("SELECT id FROM articles"))).toHaveLength(SEEDED_ARTICLES.length);
  });

  it("tolerates a failing seed and still lands its sibling (boot must not die)", async () => {
    const [first, ...rest] = SEEDED_ARTICLES;
    const { conn, calls } = fakeConn([], [first.slug]);
    await expect(seedOwnerCommissionedArticles(conn)).resolves.toBeUndefined();
    const inserted = inserts(calls);
    expect(inserted.map((c) => c.params[0])).toEqual(rest.map((a) => a.slug));
  });

  it("is wired into every boot path (fresh AND existing databases)", () => {
    const callSites = dbInitSource.match(/await seedOwnerCommissionedArticles\(conn\);/g) ?? [];
    expect(callSites).toHaveLength(2);
  });
});
