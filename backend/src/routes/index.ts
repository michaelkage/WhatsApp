import type { FastifyInstance } from "fastify";
import { pool } from "../db/index.js";
import { getWhatsAppStatus } from "../whatsapp/socket.js";
import { authenticateApiRequest, registerAuthRoutes } from "./auth.js";
import { registerSystemRoutes } from "./system.js";
import { registerConnectionRoutes } from "./connection.js";
import { registerConversationRoutes } from "./conversations.js";
import { registerAutomationRoutes } from "./automation.js";
import { registerIntelligenceRoutes } from "./intelligence.js";

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  app.get("/health", async (_request, reply) => reply.code(200).send({ status: "ok", whatsapp: getWhatsAppStatus().state }));
  app.get("/health/ready", async (_request, reply) => {
    try {
      await pool.query("SELECT 1");
      return { status: "ready", database: "connected", whatsapp: getWhatsAppStatus().state };
    } catch {
      return reply.code(503).send({ status: "not_ready", database: "unavailable", whatsapp: getWhatsAppStatus().state });
    }
  });
  app.addHook("preHandler", async (request, reply) => {
    if (request.url === "/health" || request.url === "/health/ready" || request.url === "/api/auth/session" || request.url === "/api/cron/daily-digest" || request.url === "/api/cron/dispatch") return;
    await authenticateApiRequest(request, reply);
  });
  await registerAuthRoutes(app);
  await registerSystemRoutes(app);
  await registerConnectionRoutes(app);
  await registerConversationRoutes(app);
  await registerAutomationRoutes(app);
  await registerIntelligenceRoutes(app);
}
