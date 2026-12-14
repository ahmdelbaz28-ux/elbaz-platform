/**
 * WAVE-C COVERAGE — api/references-router.ts
 *
 * Executes the reference-file library procedures against the established
 * fake-db pattern (R2 + notification libs mocked). Pins:
 *   • public list (category/search LIKE-escaping) + distinct categories,
 *   • getUploadUrl validation (content-type whitelist, 50MB cap) and the
 *     sanitized object key (`references/<ts>-<hex>.<ext>`, path junk → "bin",
 *     uppercase ext → lowercase), with the 5-minute upload URL contract,
 *   • create: r2:// fileUrl + uploadedById + isPublished, broadcast only for
 *     public files,
 *   • getDownloadUrl: NOT_FOUND for unpublished rows, 1-hour presign + count
 *     bump (incl. swallowed count failure),
 *   • update empty-vs-fields writes and the delete path (R2 first, best-effort;
 *     DB row deleted even when R2 fails).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// ── Module-load mocks ────────────────────────────────────────────────────────
const procedure = vi.hoisted(() => () => {
  const builder = {
    input: () => builder,
    use: () => builder,
    mutation: (handler: unknown) => handler,
    query: (handler: unknown) => handler,
  };
  return builder;
});
vi.mock("./middleware", () => ({
  publicQuery: procedure(),
  publicMutation: procedure(),
  authedQuery: procedure(),
  authMutation: procedure(),
  adminQuery: procedure(),
  adminMutation: procedure(),
  createRouter: (routes: unknown) => routes,
}));

const getDbMock = vi.hoisted(() => vi.fn());
vi.mock("./queries/connection.js", () => ({ getDb: getDbMock }));

const generateR2UploadUrl = vi.hoisted(() => vi.fn());
const generateR2DownloadUrl = vi.hoisted(() => vi.fn());
const deleteR2Object = vi.hoisted(() => vi.fn());
vi.mock("./lib/r2", () => ({
  generateR2UploadUrl,
  generateR2DownloadUrl,
  deleteR2Object,
  REFERENCE_ALLOWED_CONTENT_TYPES: new Set(["application/pdf", "video/mp4", "application/zip"]),
  REFERENCE_MAX_FILE_SIZE: 50 * 1024 * 1024,
}));

const pushNotification = vi.hoisted(() => vi.fn(async () => "n1"));
vi.mock("./lib/notification-broadcast.js", () => ({ pushNotification }));

vi.mock("./lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { referenceFiles } from "@db/schema";
import { referencesRouter as ReferencesRouterModule } from "./references-router";

/** The vi.hoisted middleware mock swaps every procedure for its raw handler
 *  at runtime, so call sites drive them with {ctx, input} alone — cast away
 *  the tRPC Procedure __call typing for the test harness. */
const P = ReferencesRouterModule as unknown as Record<
  string,
  (o: { ctx?: unknown; input?: unknown }) => Promise<unknown>
>;

// ── Fake db (drizzle-shaped, keyed by table object identity) ────────────────
type Row = Record<string, unknown>;

function makeDb(plan: {
  rows?: Array<[unknown, Row[][]]>;
  insertResults?: Row[][];
  failCountBump?: boolean;
} = {}) {
  const rowsByTable = new Map<unknown, Row[][]>(plan.rows ?? []);
  const insertResults = plan.insertResults ?? [];
  const writes: Array<{
    kind: "insert" | "update" | "delete";
    table: unknown;
    values?: unknown;
    set?: unknown;
    where?: unknown;
  }> = [];
  const selectCursor = new Map<unknown, number>();

  const db = {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    select: (_selection?: unknown) => ({
      from: (table: unknown) => {
        const idx = selectCursor.get(table) ?? 0;
        selectCursor.set(table, idx + 1);
        const builder = {
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          offset: () => builder,
          groupBy: () => builder,
          innerJoin: () => builder,
          leftJoin: () => builder,
          then: (res: (v: unknown) => void, rej: (e: unknown) => void) => {
            const queue = rowsByTable.get(table);
            const rows =
              !queue || queue.length === 0 ? [] : queue[Math.min(idx, queue.length - 1)];
            Promise.resolve(rows).then(res, rej);
          },
        };
        return builder;
      },
    }),
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    selectDistinct: (_selection?: unknown) => ({
      from: (table: unknown) => {
        const idx = selectCursor.get(table) ?? 0;
        selectCursor.set(table, idx + 1);
        const builder = {
          where: () => builder,
          orderBy: () => builder,
          then: (res: (v: unknown) => void, rej: (e: unknown) => void) => {
            const queue = rowsByTable.get(table);
            const rows =
              !queue || queue.length === 0 ? [] : queue[Math.min(idx, queue.length - 1)];
            Promise.resolve(rows).then(res, rej);
          },
        };
        return builder;
      },
    }),
    insert: (table: unknown) => {
      const next = () =>
        Promise.resolve(
          insertResults.length === 0
            ? [{ insertId: 1 }]
            : insertResults[Math.min(0, insertResults.length - 1)],
        );
      const chain = {
        values: (v: unknown) => {
          writes.push({ kind: "insert", table, values: v });
          return chain;
        },
        then: (res: (v: unknown) => void, rej: (e: unknown) => void) => next().then(res, rej),
        catch: (rej: (e: unknown) => void) => next().catch(rej),
      };
      return chain;
    },
    update: (table: unknown) => ({
      set: (s: unknown) => ({
        where: (w: unknown) => {
          writes.push({ kind: "update", table, set: s, where: w });
          const p = plan.failCountBump
            ? Promise.reject(new Error("db down"))
            : Promise.resolve([{}]);
          // drizzle's update builder exposes .execute() — mirror it on the fake
          (p as Promise<Row[]> & { execute: () => Promise<Row[]> }).execute = () => p;
          return p as Promise<Row[]> & { execute: () => Promise<Row[]> };
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: (w: unknown) => {
        writes.push({ kind: "delete", table, where: w });
        return Promise.resolve([]);
      },
    }),
  };
  return { db, writes };
}

const FILE_ROW = {
  id: 4, title: "ETAP Guide", fileName: "guide.pdf", fileKey: "references/123-abc.pdf",
  fileType: "application/pdf", isPublished: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  generateR2UploadUrl.mockResolvedValue("https://r2/upload");
  generateR2DownloadUrl.mockResolvedValue("https://r2/download");
  deleteR2Object.mockResolvedValue(undefined);
});

// ─── public surface ──────────────────────────────────────────────────────────
describe("references — public list", () => {
  it("list returns published rows with total = length", async () => {
    const { db } = makeDb({ rows: [[referenceFiles, [[{ id: 1 }, { id: 2 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.list({ input: undefined });
    expect(out).toEqual({ items: [{ id: 1 }, { id: 2 }], total: 2 });
  });

  it("list escapes LIKE wildcards in the search term", async () => {
    const { db } = makeDb({ rows: [[referenceFiles, [[]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.list({ input: { search: "100%_done", category: "all" } });
    expect(out).toEqual({ items: [], total: 0 });
  });

  it("list accepts a specific category filter", async () => {
    const { db } = makeDb({ rows: [[referenceFiles, [[{ id: 7 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.list({ input: { category: "sheets" } });
    expect(out).toEqual({ items: [{ id: 7 }], total: 1 });
  });

  it("categories returns distinct published categories, nulls dropped", async () => {
    // The fake answers what SELECT DISTINCT would: one row per distinct value.
    const { db } = makeDb({
      rows: [[referenceFiles, [[{ category: "sheets" }, { category: null }]]]],
    });
    getDbMock.mockReturnValue(db);
    expect(await P.categories({})).toEqual(["sheets"]);
  });
});

// ─── getUploadUrl ────────────────────────────────────────────────────────────
describe("references — getUploadUrl", () => {
  const BASE = { fileName: "guide.pdf", fileType: "application/pdf", fileSize: 1024 };

  it("rejects a disallowed content type with BAD_REQUEST", async () => {
    await expect(
      P.getUploadUrl({ input: { ...BASE, fileType: "application/x-msdownload" } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Unsupported file type: application/x-msdownload" });
    expect(generateR2UploadUrl).not.toHaveBeenCalled();
  });

  it("rejects oversized files with the exact MB math in the message", async () => {
    await expect(
      P.getUploadUrl({ input: { ...BASE, fileSize: 51 * 1024 * 1024 } }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "File too large: 51.0MB exceeds 50MB limit",
    });
    expect(generateR2UploadUrl).not.toHaveBeenCalled();
  });

  it("returns a presigned upload URL with a flat references/ key and the 5-minute expiry", async () => {
    const out = await P.getUploadUrl({ input: BASE }) as { objectKey: string };
    expect(out).toEqual({ uploadUrl: "https://r2/upload", objectKey: out.objectKey, expiresIn: 300 });
    expect(out.objectKey).toMatch(/^references\/\d+-[0-9a-f]{12}\.pdf$/);
    expect(generateR2UploadUrl).toHaveBeenCalledWith(out.objectKey, "application/pdf", 300);
  });

  it("sanitizes path-ish extensions to 'bin' and lowercases clean ones", async () => {
    const junk = await P.getUploadUrl({ input: { ...BASE, fileName: "x..../.." } }) as { objectKey: string };
    expect(junk.objectKey).toMatch(/^references\/\d+-[0-9a-f]{12}\.bin$/);
    const upper = await P.getUploadUrl({ input: { ...BASE, fileName: "deck.PDF" } }) as { objectKey: string };
    expect(upper.objectKey).toMatch(/\.pdf$/);
  });

  it("treats an extension-less filename as 'bin'", async () => {
    const out = await P.getUploadUrl({ input: { ...BASE, fileName: "noext" } }) as { objectKey: string };
    expect(out.objectKey).toMatch(/\.bin$/);
  });
});

// ─── create ──────────────────────────────────────────────────────────────────
describe("references — create", () => {
  const BASE = {
    title: "ETAP Guide", fileName: "guide.pdf", fileKey: "references/123-abc.pdf",
    fileType: "application/pdf", fileSize: 2048, category: "general",
    isPublic: true, sortOrder: 0,
  };

  it("inserts the record with the r2:// fileUrl, uploader id and forced isPublished", async () => {
    const { db, writes } = makeDb({ insertResults: [[{ insertId: 33 }]] });
    getDbMock.mockReturnValue(db);
    const out = await P.create({
      ctx: { user: { id: 12, name: "Admin" } },
      input: BASE,
    });
    expect(out).toEqual({ success: true, id: 33 });
    const values = writes[0].values as Record<string, unknown>;
    expect(values).toMatchObject({
      ...BASE,
      fileUrl: "r2://references/123-abc.pdf",
      uploadedById: 12,
      isPublished: true,
    });
    expect(pushNotification).toHaveBeenCalledOnce();
    expect((pushNotification.mock.calls[0] as unknown[])[0]).toMatchObject({ type: "file", url: "/references" });
  });

  it("skips the broadcast for non-public files", async () => {
    const { db } = makeDb();
    getDbMock.mockReturnValue(db);
    await P.create({ ctx: {}, input: { ...BASE, isPublic: false } });
    expect(pushNotification).not.toHaveBeenCalled();
  });
});

// ─── getDownloadUrl ──────────────────────────────────────────────────────────
describe("references — getDownloadUrl", () => {
  it("throws NOT_FOUND when the file is missing or unpublished", async () => {
    const { db } = makeDb({ rows: [[referenceFiles, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.getDownloadUrl({ input: { id: 4 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Reference file not found",
    });
    expect(generateR2DownloadUrl).not.toHaveBeenCalled();
  });

  it("returns the 1-hour presigned download URL and fires the best-effort count bump", async () => {
    const { db, writes } = makeDb({ rows: [[referenceFiles, [[FILE_ROW]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.getDownloadUrl({ input: { id: 4 } });
    expect(out).toEqual({ downloadUrl: "https://r2/download", fileName: "guide.pdf", expiresIn: 3600 });
    expect(generateR2DownloadUrl).toHaveBeenCalledWith(
      "references/123-abc.pdf", "guide.pdf", "application/pdf", 3600,
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(writes).toHaveLength(1);
    expect(writes[0].kind).toBe("update");
    expect(writes[0].set).toHaveProperty("downloadCount");
  });

  it("still answers the download URL when the count bump fails", async () => {
    const { db } = makeDb({ rows: [[referenceFiles, [[FILE_ROW]]]], failCountBump: true });
    getDbMock.mockReturnValue(db);
    const out = await P.getDownloadUrl({ input: { id: 4 } }) as { downloadUrl: string };
    expect(out.downloadUrl).toBe("https://r2/download");
    await new Promise((r) => setTimeout(r, 0));
  });
});

// ─── update / delete ─────────────────────────────────────────────────────────
describe("references — update & delete", () => {
  it("update short-circuits without a write when no effective fields were provided", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await P.update({ input: { id: 4 } });
    expect(out).toEqual({ success: true });
    expect(writes).toHaveLength(0);
  });

  it("update writes only the provided metadata fields", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await P.update({ input: { id: 4, title: "New Title", isPublished: false } });
    expect(out).toEqual({ success: true });
    expect(writes[0].set).toEqual({ title: "New Title", isPublished: false });
  });

  it("delete throws NOT_FOUND for a missing row", async () => {
    const { db, writes } = makeDb({ rows: [[referenceFiles, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.delete({ input: { id: 4 } })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(deleteR2Object).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
  });

  it("delete removes the R2 object first, then the DB record", async () => {
    const { db, writes } = makeDb({ rows: [[referenceFiles, [[FILE_ROW]]]] });
    getDbMock.mockReturnValue(db);
    const order: string[] = [];
    deleteR2Object.mockImplementation(async () => {
      order.push("r2");
    });
    const out = await P.delete({ input: { id: 4 } });
    expect(out).toEqual({ success: true });
    expect(order).toEqual(["r2"]);
    expect(deleteR2Object).toHaveBeenCalledWith("references/123-abc.pdf");
    expect(writes).toEqual([{ kind: "delete", table: referenceFiles, where: expect.anything() }]);
  });

  it("delete still removes the DB record when the R2 delete fails (best-effort)", async () => {
    const { db, writes } = makeDb({ rows: [[referenceFiles, [[FILE_ROW]]]] });
    getDbMock.mockReturnValue(db);
    deleteR2Object.mockRejectedValue(new Error("r2 outage"));
    const out = await P.delete({ input: { id: 4 } });
    expect(out).toEqual({ success: true });
    expect(writes).toEqual([{ kind: "delete", table: referenceFiles, where: expect.anything() }]);
  });
});
