import Fastify from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { ZodError } from "zod";
import { env } from "./config/env.js";
import { registerRoutes } from "./routes/index.js";
import { closeDatabase } from "./db/index.js";
import { startWhatsApp, stopWhatsApp } from "./whatsapp/socket.js";

const app = Fastify({
  logger: { level: env.LOG_LEVEL },
  bodyLimit: 64 * 1024,
  disableRequestLogging: env.NODE_ENV === "production"
});
await app.register(cors, {
  origin: env.FRONTEND_ORIGIN.split(",").map((origin) => origin.trim()),
  methods: ["GET", "POST", "PATCH", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "x-cron-secret"]
});
await app.register(rateLimit, { max: 90, timeWindow: "1 minute" });
await registerRoutes(app);
app.setErrorHandler((error, request, reply) => {
  request.log.error({ err: error }, "Request failed");
  if (reply.sent) return;
  const status = error instanceof ZodError ? 400 : (error.statusCode && error.statusCode >= 400 ? error.statusCode : 500);
  void reply.code(status).send({ error: status >= 500 ? "Internal server error" : error.message });
});
let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info(`Received ${signal}; shutting down`);
  try { await app.close(); } catch (error) { app.log.error(error); }
  try { await stopWhatsApp(); } catch (error) { app.log.error(error); }
  await closeDatabase();
  process.exit(0);
};
process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));
await app.listen({ port: env.PORT, host: env.HOST });
app.log.info(`API listening on ${env.HOST}:${env.PORT}`);
void startWhatsApp().catch((error) => app.log.error(error));
