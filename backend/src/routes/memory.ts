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

  app.post("/api/intelligence/commitments/:id/status", async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int().positive() }).safeParse(request.params);
    const body = z.object({
      chatJids: z.array(z.string().min(3).max(180)).min(1).max(12),
      status: z.enum(["OPEN", "COMPLETED", "CANCELLED", "UNCLEAR"])
    }).strict().safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: "Invalid commitment update." });
    const chatJids = await validateChats(body.data.chatJids);
    if (!chatJids) return reply.code(404).send({ error: "One or more selected conversations could not be found." });
    const updated = await pool.query(
      "UPDATE tracked_commitments SET status=$1, status_source='USER', updated_at=now() WHERE id=$2 AND chat_jid=ANY($3::text[]) RETURNING id",
      [body.data.status, params.data.id, chatJids]
    );
    if (!updated.rowCount) return reply.code(404).send({ error: "That commitment is not in the selected conversations." });
    return { success: true, id: params.data.id, status: body.data.status };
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
