import type { FastifyInstance } from "fastify";
import { pool } from "../db/index.js";
import { getWhatsAppStatus } from "../whatsapp/socket.js";
import { authenticateApiRequest, registerAuthRoutes } from "./auth.js";
import { registerSystemRoutes } from "./system.js";
import { registerConnectionRoutes } from "./connection.js";
import { registerConversationRoutes } from "./conversations.js";
import { registerAutomationRoutes } from "./automation.js";
import { registerIntelligenceRoutes } from "./intelligence.js";
import { registerMemoryRoutes } from "./memory.js";

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  app.get("/health/live", async () => ({ status: "alive" }));
  const readiness = async (_request: unknown, reply: import("fastify").FastifyReply) => {
    try {
      await pool.query("SELECT 1");
      return { status: "ready", database: "connected", whatsapp: getWhatsAppStatus().state };
    } catch {
      return reply.code(503).send({ status: "not_ready", database: "unavailable", whatsapp: getWhatsAppStatus().state });
    }
  };
  // Render's configured /health probe must verify the database as well as the process.
  app.get("/health", readiness);
  app.get("/health/ready", readiness);
  app.addHook("preHandler", async (request, reply) => {
    const pathname = (request.url.split("?")[0] ?? "").replace(/\/+$/, "") || "/";
    if (!pathname.startsWith("/api/")) return;
    if (pathname === "/api/auth/session" || pathname === "/api/cron/daily-digest" || pathname === "/api/cron/dispatch") return;
    await authenticateApiRequest(request, reply);
  });
  await registerAuthRoutes(app);
  await registerSystemRoutes(app);
  await registerConnectionRoutes(app);
  await registerConversationRoutes(app);
  await registerAutomationRoutes(app);
  await registerIntelligenceRoutes(app);
  await registerMemoryRoutes(app);
}
