/**
 * COVERAGE WAVE B — certificate-router.ts executing tests.
 *
 * Covers the certificate minting engine:
 *   • generate — completed-enrollment FORBIDDEN wall, idempotent re-issue,
 *     grade thresholds (≥90 Distinction / ≥80 Merit / ≥70 Pass), the
 *     below-threshold FORBIDDEN (including missing attempts counting as 0 —
 *     the passed-only-denominator audit fix), and the no-quiz course lane;
 *   • myCertificates — join projection passthrough;
 *   • verify — public lookup by number (found + null).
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
  authQuery: procedure(),
  authMutation: procedure(),
  publicQuery: procedure(),
  publicMutation: procedure(),
  createRouter: (routes: unknown) => routes,
}));

const getDbMock = vi.hoisted(() => vi.fn());
vi.mock("./queries/connection", () => ({ getDb: getDbMock, withTransaction: vi.fn(), db: getDbMock }));

import { certificates } from "@db/schema";
import { certificateRouter } from "./certificate-router";

// ── Fake drizzle-shaped db (FIFO select queue + recorded writes) ─────────
type FakeQuery = Promise<unknown[]> & {
  where: (c?: unknown) => FakeQuery;
  limit: (n?: number) => FakeQuery;
  orderBy: (o?: unknown) => FakeQuery;
  innerJoin: (t?: unknown, c?: unknown) => FakeQuery;
  leftJoin: (t?: unknown, c?: unknown) => FakeQuery;
};

function fakeQuery(rows: unknown[]): FakeQuery {
  const base = Promise.resolve(rows) as FakeQuery;
  base.where = () => fakeQuery(rows);
  base.limit = () => base;
  base.orderBy = () => fakeQuery(rows);
  base.innerJoin = () => fakeQuery(rows);
  base.leftJoin = () => fakeQuery(rows);
  return base;
}

function fakeCertDb(opts: { selects?: unknown[][] } = {}) {
  const state = { inserts: [] as Array<{ table: unknown; values: unknown }> };
  const pendingSelects = [...(opts.selects ?? [])];
  const db = {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    select: (_selection?: unknown) => ({
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
      from: (_table: unknown) => {
        const rows = pendingSelects.length > 0 ? (pendingSelects.shift() as unknown[]) : [];
        return fakeQuery(rows);
      },
    }),
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        state.inserts.push({ table, values });
        return Promise.resolve([{ insertId: 1 }]);
      },
    }),
    state,
  };
  return db;
}

let currentDb: ReturnType<typeof fakeCertDb>;

const USER = { id: 7, username: "ahmedh" };
const call = (name: keyof typeof certificateRouter, args: { ctx?: unknown; input?: unknown } = {}) =>
  (certificateRouter[name] as unknown as (a: { ctx?: unknown; input?: unknown }) => Promise<unknown>)({
    ctx: args.ctx ?? { user: USER },
    input: args.input,
  });

const COMPLETED_ENROLLMENT = { id: 9, userId: USER.id, courseId: 3, isCompleted: true };
const COURSE_ROW = { id: 3, titleEn: "Intro Electrical" };
const STUDENT_ROW = { name: "Ahmed Hassan", username: "ahmedh" };

beforeEach(() => {
  currentDb = fakeCertDb();
  getDbMock.mockReset().mockImplementation(() => currentDb);
});

describe("certificate generate", () => {
  it("no completed (active) enrollment → FORBIDDEN, nothing minted", async () => {
    currentDb = fakeCertDb({ selects: [[], []] });
    await expect(call("generate", { input: { courseId: 3 } })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "You must complete the course to earn a certificate",
    });
    expect(currentDb.state.inserts).toHaveLength(0);
  });

  it("an already-minted certificate is returned idempotently (alreadyExists:true)", async () => {
    currentDb = fakeCertDb({
      selects: [[COMPLETED_ENROLLMENT], [{ certificateNumber: "EE-CERT-OLD-1" }]],
    });
    const result = (await call("generate", { input: { courseId: 3 } })) as {
      certificateNumber: string;
      alreadyExists: boolean;
    };
    expect(result).toEqual({ certificateNumber: "EE-CERT-OLD-1", alreadyExists: true });
    expect(currentDb.state.inserts).toHaveLength(0);
  });

  it("avg 95 → grade Distinction, certificate inserted with the score and enrollment link", async () => {
    currentDb = fakeCertDb({
      selects: [
        [COMPLETED_ENROLLMENT],
        [],
        [{ lessonId: 1 }],
        [{ lessonId: 1, quizScore: 95 }],
        [COURSE_ROW],
        [STUDENT_ROW],
      ],
    });
    const result = (await call("generate", { input: { courseId: 3 } })) as {
      certificateNumber: string;
      alreadyExists: boolean;
      grade: string;
      averageScore: number;
      courseName?: string;
      studentName?: string;
    };

    expect(result.alreadyExists).toBe(false);
    expect(result.grade).toBe("Distinction");
    expect(result.averageScore).toBe(95);
    expect(result.courseName).toBe("Intro Electrical");
    expect(result.studentName).toBe("Ahmed Hassan");
    expect(result.certificateNumber).toMatch(/^EE-CERT-\d+-[A-Za-z0-9_-]{8}$/); // nanoid alphabet

    const insert = currentDb.state.inserts.find((i) => i.table === certificates)!;
    expect(insert.values).toMatchObject({
      userId: USER.id,
      courseId: 3,
      enrollmentId: 9,
      grade: "Distinction",
      averageScore: 95,
      verified: true,
    });
  });

  it("avg 85 → grade Merit", async () => {
    currentDb = fakeCertDb({
      selects: [
        [COMPLETED_ENROLLMENT],
        [],
        [{ lessonId: 1 }, { lessonId: 2 }],
        [{ lessonId: 1, quizScore: 95 }, { lessonId: 2, quizScore: 75 }],
        [COURSE_ROW],
        [STUDENT_ROW],
      ],
    });
    const result = (await call("generate", { input: { courseId: 3 } })) as { grade: string; averageScore: number };
    expect(result.grade).toBe("Merit");
    expect(result.averageScore).toBe(85);
  });

  it("avg 72 → grade Pass (70-79 band)", async () => {
    currentDb = fakeCertDb({
      selects: [
        [COMPLETED_ENROLLMENT],
        [],
        [{ lessonId: 1 }, { lessonId: 2 }],
        [{ lessonId: 1, quizScore: 95 }, { lessonId: 2, quizScore: 50 }],
        [COURSE_ROW],
        [STUDENT_ROW],
      ],
    });
    const result = (await call("generate", { input: { courseId: 3 } })) as { grade: string; averageScore: number };
    expect(result.grade).toBe("Pass");
    expect(result.averageScore).toBe(73); // round((95 + 50) / 2) = round(72.5)
  });

  it("below 70 across ALL published quiz lessons → FORBIDDEN (missing attempts count as 0)", async () => {
    // One passed quiz at 95 is NOT enough when a second quiz was never taken:
    // the denominator is every published quiz lesson, not just passed ones.
    currentDb = fakeCertDb({
      selects: [
        [COMPLETED_ENROLLMENT],
        [],
        [{ lessonId: 1 }, { lessonId: 2 }],
        [{ lessonId: 1, quizScore: 95 }],
        [COURSE_ROW],
        [STUDENT_ROW],
      ],
    });
    await expect(call("generate", { input: { courseId: 3 } })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Assessment score below the certification threshold — pass the course quizzes first",
    });
    expect(currentDb.state.inserts).toHaveLength(0);
  });

  it("a course with NO quizzes mints a certificate with averageScore 0 (no threshold to fail)", async () => {
    currentDb = fakeCertDb({
      selects: [[COMPLETED_ENROLLMENT], [], [], [], [COURSE_ROW], [STUDENT_ROW]],
    });
    const result = (await call("generate", { input: { courseId: 3 } })) as {
      grade: string;
      averageScore: number;
      alreadyExists: boolean;
    };
    expect(result.grade).toBe("Pass");
    expect(result.averageScore).toBe(0);
    expect(result.alreadyExists).toBe(false);
    expect(currentDb.state.inserts.find((i) => i.table === certificates)).toBeDefined();
  });
});

describe("certificate myCertificates + verify", () => {
  it("myCertificates returns the user's issued certificates (ordered, joined course name)", async () => {
    const rows = [{ id: 1, certificateNumber: "EE-CERT-OLD-1", grade: "Pass", courseName: "Intro" }];
    currentDb = fakeCertDb({ selects: [rows] });
    const result = (await call("myCertificates")) as unknown[];
    expect(result).toEqual(rows);
  });

  it("verify resolves a certificate number to the public projection", async () => {
    const cert = { id: 1, certificateNumber: "EE-CERT-OLD-1", grade: "Distinction", studentName: "Ahmed Hassan" };
    currentDb = fakeCertDb({ selects: [[cert]] });
    const result = (await call("verify", { input: { certificateNumber: "EE-CERT-OLD-1" }, ctx: { user: undefined } })) as typeof cert;
    expect(result).toEqual(cert);
  });

  it("verify returns null for an unknown certificate number", async () => {
    currentDb = fakeCertDb({ selects: [[]] });
    const result = (await call("verify", { input: { certificateNumber: "EE-CERT-GHOST" }, ctx: { user: undefined } }));
    expect(result).toBeNull();
  });
});
