import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, desc, eq, gt, lt, ne, sql } from "drizzle-orm";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { db } from "../db/index.js";
import { apiSessions } from "../db/schema.js";
import { DEVICE_SESSION_REFRESH_INTERVAL_MS, deviceSessionExpiry } from "../services/device-session.js";

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

const hashSessionToken = (token: string) => createHash("sha256").update(token).digest("hex");
function safeRouteHint(url: string): string {
  const pathname = (url.split("?")[0] ?? "").replace(/\/+$/, "") || "/";
  if (pathname === "/health/live") return "health_liveness";
  if (pathname === "/health" || pathname === "/health/ready") return "health_readiness";
  if (/^\/api\/chats\/[^/]+\/messages\/[^/]+\/media$/.test(pathname)) return "chat_message_media";
  if (/^\/api\/chats\/[^/]+\/messages\/?$/.test(pathname)) return "chat_messages";
  if (/^\/api\/chats\/[^/]+/.test(pathname)) return "chat_route";
  if (pathname.startsWith("/api/auth/")) return "auth_route";
  if (pathname.startsWith("/api/")) return "api_route";
  return "non_api_route";
}


export async function authenticateApiRequest(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const authorization = request.headers.authorization ?? "";
  const token = authorization.toLowerCase().startsWith("bearer ") ? authorization.slice(7).trim() : "";
  if (!token) {
    request.log.warn({ routeHint: safeRouteHint(request.url), method: request.method, authFailure: "missing_bearer_token" }, "API request rejected");
    await reply.code(401).send({ error: "Unauthorized" });
    return;
  }
  const [session] = await db.select({ id: apiSessions.id, lastSeenAt: apiSessions.lastSeenAt })
    .from(apiSessions).where(and(
      eq(apiSessions.tokenHash, hashSessionToken(token)),
      gt(apiSessions.expiresAt, new Date()),
      sql`${apiSessions.revokedAt} IS NULL`
    )).limit(1);
  if (session) {
    const now = new Date();
    await db.update(apiSessions).set({ lastSeenAt: now, expiresAt: deviceSessionExpiry(now) }).where(and(
      eq(apiSessions.id, session.id),
      lt(apiSessions.lastSeenAt, new Date(now.getTime() - DEVICE_SESSION_REFRESH_INTERVAL_MS))
    ));
    return;
  }
  // Temporary compatibility path for clients that have not yet exchanged APP_API_KEY.
  if (safeEqual(token, process.env.APP_API_KEY ?? "")) return;

  // Diagnose stale/revoked device sessions without ever logging the bearer token or its hash.
  const [inactiveSession] = await db.select({
    revokedAt: apiSessions.revokedAt
  }).from(apiSessions).where(eq(apiSessions.tokenHash, hashSessionToken(token))).limit(1);
  const authFailure = inactiveSession?.revokedAt
    ? "revoked_device_session"
    : inactiveSession ? "expired_device_session" : "unknown_or_invalid_token";
  request.log.warn({ routeHint: safeRouteHint(request.routeOptions.url ?? request.url), method: request.method, authFailure }, "API request rejected");
  await reply.code(401).send({ error: "Unauthorized" });
}

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/auth/session", {
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const body = z.object({
      apiKey: z.string().min(24).max(512),
      deviceName: z.string().trim().min(1).max(80).default("Unknown device")
    }).strict().safeParse(request.body);
    if (!body.success || !safeEqual(body.data.apiKey, process.env.APP_API_KEY ?? "")) {
      return reply.code(401).send({ error: "The backend API key is incorrect." });
    }
    const now = new Date();
    const expiresAt = deviceSessionExpiry(now);
    const token = randomBytes(32).toString("base64url");
    const id = randomUUID();
    await db.delete(apiSessions).where(lt(apiSessions.expiresAt, now));
    await db.insert(apiSessions).values({
      id, tokenHash: hashSessionToken(token),
      deviceName: body.data.deviceName.replaceAll(String.fromCharCode(13), " ").replaceAll(String.fromCharCode(10), " ").replaceAll(String.fromCharCode(9), " ").slice(0, 80),
      createdAt: now, lastSeenAt: now, expiresAt
    });
    reply.header("Cache-Control", "no-store");
    return { token, expiresAt: expiresAt.toISOString(), sessionId: id };
  });

  app.get("/api/auth/sessions", async () => db.select({
    id: apiSessions.id, deviceName: apiSessions.deviceName,
    createdAt: apiSessions.createdAt, lastSeenAt: apiSessions.lastSeenAt,
    expiresAt: apiSessions.expiresAt
  }).from(apiSessions).where(and(
    gt(apiSessions.expiresAt, new Date()),
    sql`${apiSessions.revokedAt} IS NULL`
  )).orderBy(desc(apiSessions.lastSeenAt)));

  app.delete("/api/auth/sessions/others", async (request, reply) => {
    const authorization = request.headers.authorization ?? "";
    const token = authorization.toLowerCase().startsWith("bearer ") ? authorization.slice(7).trim() : "";
    if (!token) return reply.code(401).send({ error: "Unauthorized" });
    const currentHash = hashSessionToken(token);
    const now = new Date();
    const [currentSession] = await db.select({ id: apiSessions.id }).from(apiSessions).where(and(
      eq(apiSessions.tokenHash, currentHash),
      gt(apiSessions.expiresAt, now),
      sql`${apiSessions.revokedAt} IS NULL`
    )).limit(1);
    if (!currentSession) return reply.code(401).send({ error: "Sign out other devices requires an active device session." });
    const revokedAt = now;
    const revoked = await db.update(apiSessions).set({ revokedAt }).where(and(
      ne(apiSessions.tokenHash, currentHash),
      gt(apiSessions.expiresAt, revokedAt),
      sql`${apiSessions.revokedAt} IS NULL`
    )).returning({ id: apiSessions.id });
    return { success: true, revoked: revoked.length };
  });

  app.delete("/api/auth/sessions/:id", async (request, reply) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid device session." });
    const [revoked] = await db.update(apiSessions).set({ revokedAt: new Date() }).where(and(
      eq(apiSessions.id, params.data.id),
      sql`${apiSessions.revokedAt} IS NULL`
    )).returning({ id: apiSessions.id });
    if (!revoked) return reply.code(404).send({ error: "Device session not found or already revoked." });
    return { success: true };
  });
}
