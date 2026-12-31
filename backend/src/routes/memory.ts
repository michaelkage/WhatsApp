import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "../db/index.js";
import { getIntelligenceOverview, refreshIntelligence, searchIntelligence } from "../services/semantic-intelligence.js";

const selectedChats = z.object({ chatJids: z.array(z.string().min(3).max(180)).min(1).max(12) }).strict();

async function validateChats(chatJids: string[]) {
  const unique = [...new Set(chatJids)];
  const result = await pool.query<{ jid: string }>("SELECT jid FROM chats WHERE jid = ANY($1::text[])", [unique]);
  if (result.rows.length !== unique.length) return null;
  return unique;
}

export async function registerMemoryRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/intelligence/refresh", async (request, reply) => {
    const parsed = selectedChats.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Choose between one and twelve conversations." });
    const chatJids = await validateChats(parsed.data.chatJids);
    if (!chatJids) return reply.code(404).send({ error: "One or more selected conversations could not be found." });
    try {
      const result = await refreshIntelligence(chatJids);
      return { success: true, ...result };
    } catch (error) {
      request.log.error({ err: error, chatCount: chatJids.length }, "Persistent conversation intelligence refresh failed");
      return reply.code(502).send({ error: "Could not update saved memory. Your existing profiles and records have been kept; try again shortly." });
    }
  });

  app.post("/api/intelligence/overview", async (request, reply) => {
    const parsed = selectedChats.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Choose between one and twelve conversations." });
    const chatJids = await validateChats(parsed.data.chatJids);
    if (!chatJids) return reply.code(404).send({ error: "One or more selected conversations could not be found." });
    return getIntelligenceOverview(chatJids);
  });

  app.post("/api/intelligence/search", async (request, reply) => {
    const parsed = z.object({
      chatJids: z.array(z.string().min(3).max(180)).min(1).max(12),
      question: z.string().trim().min(1).max(1200)
    }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Choose conversations and enter a search." });
    const chatJids = await validateChats(parsed.data.chatJids);
    if (!chatJids) return reply.code(404).send({ error: "One or more selected conversations could not be found." });
    return searchIntelligence(chatJids, parsed.data.question);
  });
}
