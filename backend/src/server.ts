import Fastify from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { ZodError } from "zod";
import { env } from "./config/env.js";
import { registerRoutes } from "./routes/index.js";
import { closeDatabase } from "./db/index.js";
import { startWhatsApp, stopWhatsApp } from "./whatsapp/socket.js";
import { startMessageWorker, stopMessageWorker } from "./whatsapp/processor.js";

const app = Fastify({
  logger: { level: env.LOG_LEVEL },
  bodyLimit: 64 * 1024,
  disableRequestLogging: env.NODE_ENV === "production"
});
await app.register(cors, {
  origin: env.FRONTEND_ORIGIN.split(",").map((origin) => origin.trim()),
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "x-cron-secret", "Idempotency-Key"]
});
await app.register(rateLimit, { max: 90, timeWindow: "1 minute" });
app.addHook("onSend", async (request, reply, payload) => {
  if (request.url.startsWith("/api/") || request.url === "/health/ready") {
    reply.header("Cache-Control", "private, no-store, max-age=0");
    reply.header("Pragma", "no-cache");
  }
  return payload;
});
await registerRoutes(app);
app.setErrorHandler((error, request, reply) => {
  request.log.error({ err: error }, "Request failed");
  if (reply.sent) return;
  const statusCode = error instanceof ZodError ? 400
    : error instanceof Error && "statusCode" in error && typeof error.statusCode === "number" && error.statusCode >= 400
      ? error.statusCode : 500;
  const message = error instanceof Error ? error.message : "Invalid request";
  void reply.code(statusCode).send({ error: statusCode >= 500 ? "Internal server error" : message });
});
let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info(`Received ${signal}; shutting down`);
  try { await app.close(); } catch (error) { app.log.error({ err: error }); }
  try { await stopWhatsApp(); } catch (error) { app.log.error({ err: error }); }
  try { await stopMessageWorker(); } catch (error) { app.log.error({ err: error }); }
  await closeDatabase();
  process.exit(0);
};
process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));
await app.listen({ port: env.PORT, host: env.HOST });
app.log.info(`API listening on ${env.HOST}:${env.PORT}`);
await startMessageWorker();
void startWhatsApp().catch((error) => app.log.error({ err: error }));
