/**
 * COVERAGE SUITE — api/export-router.ts (Task 4-f, wave F).
 *
 * Executes all four admin export procedures (users / payments / enrollments /
 * courses) directly against the handlers produced by the mocked tRPC
 * procedure-builder chain, with the db boundary faked as a drizzle-shaped
 * thenable keyed by table identity. Pins:
 *   • the exact CSV header wire shape per entity + cell escaping (CSV-injection
 *     neutralization, comma/quote wrapping, null/undefined → empty cell),
 *   • json payload passthrough, count, truncated and pagination defaults,
 *   • limit/offset defaults (no input) and the explicit pagination contract.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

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
  adminQuery: procedure(),
  adminMutation: procedure(),
  authedQuery: procedure(),
  authMutation: procedure(),
  publicQuery: procedure(),
  publicMutation: procedure(),
  createRouter: (routes: unknown) => routes,
}));

const getDbMock = vi.hoisted(() => vi.fn());
vi.mock("./queries/connection.js", () => ({ getDb: getDbMock, db: {} }));

import { courses, enrollments, payments, users } from "@db/schema";
import { exportRouter } from "./export-router";

type Row = Record<string, unknown>;
interface ExportPayload {
  csv: string;
  json: Row[];
  count: number;
  truncated: boolean;
  pagination: { limit: number; offset: number; hasMore: boolean };
}
type Handler = (args: { input?: unknown }) => Promise<ExportPayload>;

const handlers = exportRouter as unknown as Record<string, Handler>;

/** Drizzle-shaped thenable fake: select(...).from(table)[.leftJoin(...)…]
 *  resolves the row list registered for that table object identity. */
function makeDb(rowsByTable: Map<unknown, Row[]>) {
  const makeBuilder = (table: unknown) => {
    const builder = {
      leftJoin: () => builder,
      innerJoin: () => builder,
      orderBy: () => builder,
      limit: () => builder,
      offset: () => builder,
      then: (res: (v: unknown) => void, rej: (e: unknown) => void) => {
        Promise.resolve(rowsByTable.get(table) ?? []).then(res, rej);
      },
    };
    return builder;
  };
  const db = {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    select: (_selection: unknown) => ({ from: (table: unknown) => makeBuilder(table) }),
  };
  return db;
}

beforeEach(() => {
  getDbMock.mockReset();
});

describe("export-router.coverage — users export", () => {
  it("default input → exact CSV header, ISO dates, formula-injection + comma/quote escaping, json passthrough, pagination defaults", async () => {
    getDbMock.mockImplementation(() =>
      makeDb(
        new Map<unknown, Row[]>([
          [
            users,
            [
              {
                id: 1,
                username: "u1",
                name: "Ok Name",
                email: "a@b.c",
                role: "student",
                preferredLanguage: "en",
                createdAt: new Date("2026-01-02T03:04:05.000Z"),
                lastSignInAt: new Date("2026-01-03T00:00:00.000Z"),
              },
              {
                id: 2,
                username: "u2",
                name: " =cmd()",
                email: 'x"y,z',
                role: "admin",
                preferredLanguage: null,
                createdAt: null,
                lastSignInAt: null,
              },
            ],
          ],
        ]),
      ),
    );

    const out = await handlers.users({});
    expect(getDbMock).toHaveBeenCalledTimes(1);
    const lines = out.csv.split("\n");
    expect(lines[0]).toBe("ID,Username,Name,Email,Role,Language,Created,Last Sign In");
    expect(lines[1]).toBe("1,u1,Ok Name,a@b.c,student,en,2026-01-02T03:04:05.000Z,2026-01-03T00:00:00.000Z");
    // " =cmd()" gets the anti-formula apostrophe prefix; 'x"y,z' is quote-wrapped with doubled quotes
    expect(lines[2]).toBe(`2,u2,' =cmd()',"x""y,z",admin,,,`);
    expect(out.json).toHaveLength(2);
    expect(out.json[1]).toMatchObject({ id: 2, username: "u2" });
    expect(out.count).toBe(2);
    expect(out.truncated).toBe(false);
    expect(out.pagination).toEqual({ limit: 1000, offset: 0, hasMore: false });
  });

  it("rows.length === limit flips truncated/hasMore and passes offset through", async () => {
    getDbMock.mockImplementation(() =>
      makeDb(new Map<unknown, Row[]>([[users, [{ id: 9, username: "solo" }]]])),
    );
    const out = await handlers.users({ input: { limit: 1, offset: 50, format: "csv" } });
    expect(out.count).toBe(1);
    expect(out.truncated).toBe(true);
    expect(out.pagination).toEqual({ limit: 1, offset: 50, hasMore: true });
  });

  it("whitespace-padded formula cells and newline cells are neutralized too (run-3 fix)", async () => {
    getDbMock.mockImplementation(() =>
      makeDb(
        new Map<unknown, Row[]>([
          [
            users,
            [{ id: 3, username: "u3", name: " \t=HYPERLINK(x)", email: "multi\nline,with\"q" }],
          ],
        ]),
      ),
    );
    const out = await handlers.users({});
    expect(out.csv).toContain(`' \t=HYPERLINK(x)`);
    expect(out.csv).toContain(`"multi\nline,with""q"`);
  });
});

describe("export-router.coverage — payments export", () => {
  it("payments header + amount/method/status columns land in the CSV and json payload", async () => {
    getDbMock.mockImplementation(() =>
      makeDb(
        new Map<unknown, Row[]>([
          [
            payments,
            [
              {
                id: 9,
                userId: 4,
                courseId: 2,
                amount: "199.00",
                currency: "EGP",
                paymentMethod: "card",
                status: "succeeded",
                createdAt: new Date("2026-02-03T04:05:06.000Z"),
              },
              { id: 10, userId: 5, courseId: null, amount: "0.00", currency: "EGP", paymentMethod: "wallet", status: "failed", createdAt: null },
            ],
          ],
        ]),
      ),
    );
    const out = await handlers.payments({});
    const lines = out.csv.split("\n");
    expect(lines[0]).toBe("ID,User ID,Course ID,Amount,Currency,Method,Status,Created");
    expect(lines[1]).toBe("9,4,2,199.00,EGP,card,succeeded,2026-02-03T04:05:06.000Z");
    expect(lines[2]).toBe("10,5,,0.00,EGP,wallet,failed,");
    expect(out.count).toBe(2);
    expect(out.pagination).toEqual({ limit: 1000, offset: 0, hasMore: false });
  });
});

describe("export-router.coverage — enrollments export (left joins)", () => {
  it("joined user/course fields fill the CSV; null join sides collapse to empty cells", async () => {
    getDbMock.mockImplementation(() =>
      makeDb(
        new Map<unknown, Row[]>([
          [
            enrollments,
            [
              {
                id: 7,
                userId: 4,
                courseId: 2,
                status: "active",
                progress: 55,
                enrolledAt: new Date("2026-03-01T00:00:00.000Z"),
                completedAt: new Date("2026-03-02T00:00:00.000Z"),
                userName: "Ali",
                userUsername: "ali",
                courseTitle: "ETAP Basics",
                courseSlug: "etap-basics",
              },
              {
                id: 8,
                userId: 6,
                courseId: 99,
                status: "pending",
                progress: 0,
                enrolledAt: new Date("2026-03-03T00:00:00.000Z"),
                completedAt: null,
                userName: null,
                userUsername: null,
                courseTitle: null,
                courseSlug: null,
              },
            ],
          ],
        ]),
      ),
    );
    const out = await handlers.enrollments({});
    const lines = out.csv.split("\n");
    expect(lines[0]).toBe("ID,User,Username,Course,Slug,Status,Progress,Created,Completed");
    expect(lines[1]).toBe("7,Ali,ali,ETAP Basics,etap-basics,active,55,2026-03-01T00:00:00.000Z,2026-03-02T00:00:00.000Z");
    expect(lines[2]).toBe("8,,,,,pending,0,2026-03-03T00:00:00.000Z,");
    expect(out.json[1]).toMatchObject({ id: 8, courseSlug: null });
    expect(out.count).toBe(2);
  });
});

describe("export-router.coverage — courses export", () => {
  it("courses CSV carries the fixed EGP currency column and course flags", async () => {
    getDbMock.mockImplementation(() =>
      makeDb(
        new Map<unknown, Row[]>([
          [
            courses,
            [
              {
                id: 3,
                slug: "etap-basics",
                titleEn: "ETAP Basics",
                titleAr: "أساسيات إيتاب",
                price: "299.00",
                isFeatured: 1,
                isPublished: 1,
                level: "advanced",
                studentCount: 12,
                createdAt: new Date("2026-04-01T00:00:00.000Z"),
              },
            ],
          ],
        ]),
      ),
    );
    const out = await handlers.courses({});
    const lines = out.csv.split("\n");
    expect(lines[0]).toBe("ID,Slug,Title EN,Title AR,Price,Currency,Featured,Published,Level,Students,Created");
    expect(lines[1]).toBe("3,etap-basics,ETAP Basics,أساسيات إيتاب,299.00,EGP,1,1,advanced,12,2026-04-01T00:00:00.000Z");
    expect(out.json[0]).toMatchObject({ slug: "etap-basics", studentCount: 12 });
    expect(out.count).toBe(1);
    expect(out.truncated).toBe(false);
  });
});
