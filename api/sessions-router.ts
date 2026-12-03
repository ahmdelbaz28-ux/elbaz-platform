import { userSessions, users } from "@db/schema";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { evictUserAuthCache } from "./context.js";
import { getClientIpFromHeaders } from "./lib/client-ip";
import { authMutation, authQuery, createRouter } from "./middleware";
import { getDb } from "./queries/connection";

export const sessionsRouter = createRouter({
  list: authQuery.query(async ({ ctx }) => {
    const db = getDb();
    return await db
      .select()
      .from(userSessions)
      .where(and(eq(userSessions.userId, ctx.user.id), eq(userSessions.isRevoked, false)))
      .orderBy(desc(userSessions.lastActiveAt));
  }),

  register: authMutation
    .input(z.object({
      // ✅ SECURITY FIX (cfskill audit run-3, U5-03): bounds mirror the column
      // widths (varchar 255/100/45) — previously unbounded strings produced a
      // raw MySQL 500 instead of a clean 400 for oversized device metadata.
      deviceFingerprint: z.string().max(255).optional(),
      deviceName: z.string().max(100).optional(),
      browser: z.string().max(100).optional(),
      os: z.string().max(100).optional(),
      ipAddress: z.string().max(45).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();

      if (input.deviceFingerprint) {
        const [existing] = await db
          .select({ id: userSessions.id })
          .from(userSessions)
          .where(and(
            eq(userSessions.userId, ctx.user.id),
            eq(userSessions.deviceFingerprint, input.deviceFingerprint),
            eq(userSessions.isRevoked, false),
          ))
          .limit(1);

        if (existing) {
          await db
            .update(userSessions)
            .set({ lastActiveAt: new Date() })
            .where(eq(userSessions.id, existing.id));
          return { success: true, id: existing.id };
        }
      }

      const [session] = await db.insert(userSessions).values({
        userId: ctx.user.id,
        deviceFingerprint: input.deviceFingerprint || null,
        deviceName: input.deviceName || null,
        browser: input.browser || null,
        os: input.os || null,
        // ✅ SECURITY FIX (audit run-3, sessions-ip-server-derived): the IP
        // shown in the device manager was previously taken VERBATIM from the
        // client input (attacker-chosen display data). Derive it from the
        // request headers instead; the client-supplied value is ignored.
        ipAddress: getClientIpFromHeaders(ctx.req.headers) || null,
      });

      return { success: true, id: Number(session.insertId) };
    }),

  revoke: authMutation
    .input(z.object({ sessionId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const [session] = await db
        .select({ userId: userSessions.userId })
        .from(userSessions)
        .where(and(eq(userSessions.id, input.sessionId), eq(userSessions.userId, ctx.user.id)))
        .limit(1);

      if (!session) throw new TRPCError({ code: "NOT_FOUND", message: "Session not found" });

      await db
        .update(userSessions)
        .set({ isRevoked: true })
        .where(eq(userSessions.id, input.sessionId));

      // ✅ SECURITY FIX (audit run-1, sessions.revoke.never-enforced): the auth
      // boundary (context.ts) checks only users.tokenVersion — marking the row
      // isRevoked alone left the "revoked" JWT fully valid. Bump tokenVersion
      // so revocation terminates access (all-device semantics, matching
      // revokeAll below).
      // ✅ SECURITY FIX (pre-launch audit run-2, sessions.revoke.broken-sql):
      // the template was `sql`${"$"}{users.tokenVersion} + 1`` — the escaped
      // `${"$"}` made drizzle emit the literal string `$` as a bound param and
      // `{users.tokenVersion}` as raw SQL text, producing invalid MySQL
      // ("'$'{users.tokenVersion} + 1") → the update 500'd and the revoked
      // JWT stayed valid. Correct interpolation form (identical to revokeAll
      // below) + cache eviction so revocation is also instant, not 30s.
      await db
        .update(users)
        .set({ tokenVersion: sql`${users.tokenVersion} + 1` })
        .where(eq(users.id, ctx.user.id));
      evictUserAuthCache(ctx.user.id);

      return { success: true };
    }),

  revokeAll: authMutation.mutation(async ({ ctx }) => {
    const db = getDb();
    await db
      .update(userSessions)
      .set({ isRevoked: true })
      .where(eq(userSessions.userId, ctx.user.id));
    // ✅ SECURITY FIX (audit run-1): the state the auth boundary actually
    // checks is users.tokenVersion — without bumping it, "log out everywhere"
    // left every held JWT fully valid until expiry.
    await db
      .update(users)
      .set({ tokenVersion: sql`${users.tokenVersion} + 1` })
      .where(eq(users.id, ctx.user.id));
    // ✅ SECURITY FIX (pre-launch audit run-2): drop the 30s user-cache window
    // so revocation takes effect on the very next request.
    evictUserAuthCache(ctx.user.id);
    return { success: true };
  }),

  touch: authMutation
    .input(z.object({ sessionId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      await db
        .update(userSessions)
        .set({ lastActiveAt: new Date() })
        .where(and(eq(userSessions.id, input.sessionId), eq(userSessions.userId, ctx.user.id)));
      return { success: true };
    }),
});
