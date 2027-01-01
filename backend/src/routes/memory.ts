import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "../db/index.js";
import { getIntelligenceOverview, refreshIntelligence, searchIntelligence } from "../services/semantic-intelligence.js";
import { getNotifications, getRelationshipInsights } from "../services/intelligence-lifecycle.js";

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

  app.post("/api/intelligence/memories/:id/pin", async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int().positive() }).safeParse(request.params);
    const body = z.object({
      chatJids: z.array(z.string().min(3).max(180)).min(1).max(12),
      pinned: z.boolean()
    }).strict().safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: "Invalid memory pin update." });
    const chatJids = await validateChats(body.data.chatJids);
    if (!chatJids) return reply.code(404).send({ error: "One or more selected conversations could not be found." });
    const updated = await pool.query(
      "UPDATE conversation_memories SET is_pinned=$1, updated_at=now() WHERE id=$2 AND chat_jid=ANY($3::text[]) RETURNING id",
      [body.data.pinned, params.data.id, chatJids]
    );
    if (!updated.rowCount) return reply.code(404).send({ error: "That memory is not in the selected conversations." });
    return { success: true, id: params.data.id, isPinned: body.data.pinned };
  });

  app.put("/api/intelligence/memories/:id", async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int().positive() }).safeParse(request.params);
    const body = z.object({
      chatJids: z.array(z.string().min(3).max(180)).min(1).max(12),
      subject: z.string().trim().min(1).max(120),
      fact: z.string().trim().min(1).max(500),
      category: z.enum(["PREFERENCE","PROJECT","RELATIONSHIP","DECISION","CONTEXT","OTHER"])
    }).strict().safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: "Enter a subject, fact and valid category." });
    const chatJids = await validateChats(body.data.chatJids);
    if (!chatJids) return reply.code(404).send({ error: "One or more selected conversations could not be found." });
    const updated = await pool.query(
      `UPDATE conversation_memories SET subject=$1, fact=$2, category=$3, user_edited=true, edited_at=now(), updated_at=now()
       WHERE id=$4 AND chat_jid=ANY($5::text[])
       RETURNING id, chat_jid AS "chatJid", subject, category, fact, confidence,
         evidence_message_ids AS "evidenceMessageIds", last_observed_at AS "lastObservedAt",
         is_pinned AS "isPinned", user_edited AS "userEdited"`,
      [body.data.subject, body.data.fact, body.data.category, params.data.id, chatJids]
    );
    if (!updated.rowCount) return reply.code(404).send({ error: "That memory is not in the selected conversations." });
    return updated.rows[0];
  });

  app.delete("/api/intelligence/memories/:id", async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int().positive() }).safeParse(request.params);
    const body = z.object({ chatJids: z.array(z.string().min(3).max(180)).min(1).max(12) }).strict().safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: "Invalid memory deletion request." });
    const chatJids = await validateChats(body.data.chatJids);
    if (!chatJids) return reply.code(404).send({ error: "One or more selected conversations could not be found." });
    const deleted = await pool.query(
      "DELETE FROM conversation_memories WHERE id=$1 AND chat_jid=ANY($2::text[]) RETURNING id",
      [params.data.id, chatJids]
    );
    if (!deleted.rowCount) return reply.code(404).send({ error: "That memory is not in the selected conversations." });
    return { success: true, id: params.data.id };
  });

  app.get("/api/intelligence/notifications", async (request) => {
    const limit = z.coerce.number().int().min(1).max(100).default(80).parse((request.query as { limit?: string }).limit);
    return getNotifications(limit);
  });

  app.post("/api/intelligence/notifications/selected", async (request, reply) => {
    const parsed=selectedChats.safeParse(request.body);
    if(!parsed.success)return reply.code(400).send({error:"Choose between one and twelve conversations."});
    const chatJids=await validateChats(parsed.data.chatJids);
    if(!chatJids)return reply.code(404).send({error:"One or more selected conversations could not be found."});
    return getNotifications(80,chatJids);
  });

  app.post("/api/intelligence/notifications/:id/read", async (request, reply) => {
    const params=z.object({id:z.coerce.number().int().positive()}).safeParse(request.params);
    if(!params.success)return reply.code(400).send({error:"Invalid notification."});
    const updated=await pool.query("UPDATE intelligence_notifications SET read_at=coalesce(read_at,now()) WHERE id=$1 AND dismissed_at IS NULL RETURNING id",[params.data.id]);
    if(!updated.rowCount)return reply.code(404).send({error:"Notification not found."});
    return {success:true,id:params.data.id};
  });

  app.post("/api/intelligence/notifications/:id/dismiss", async (request, reply) => {
    const params=z.object({id:z.coerce.number().int().positive()}).safeParse(request.params);
    if(!params.success)return reply.code(400).send({error:"Invalid notification."});
    const updated=await pool.query("UPDATE intelligence_notifications SET dismissed_at=now(),read_at=coalesce(read_at,now()) WHERE id=$1 AND dismissed_at IS NULL RETURNING id",[params.data.id]);
    if(!updated.rowCount)return reply.code(404).send({error:"Notification not found."});
    return {success:true,id:params.data.id};
  });

  app.get("/api/intelligence/preferences", async () => {
    const result=await pool.query("SELECT proactive_enabled AS \"proactiveEnabled\",due_soon_days AS \"dueSoonDays\",relationship_insights_enabled AS \"relationshipInsightsEnabled\",voice_transcription_enabled AS \"voiceTranscriptionEnabled\" FROM intelligence_preferences WHERE id='default'");
    return result.rows[0] ?? {proactiveEnabled:true,dueSoonDays:3,relationshipInsightsEnabled:true,voiceTranscriptionEnabled:false};
  });

  app.put("/api/intelligence/preferences", async (request, reply) => {
    const parsed=z.object({
      proactiveEnabled:z.boolean().optional(),dueSoonDays:z.number().int().min(1).max(14).optional(),
      relationshipInsightsEnabled:z.boolean().optional(),voiceTranscriptionEnabled:z.boolean().optional()
    }).strict().refine((value)=>Object.keys(value).length>0).safeParse(request.body);
    if(!parsed.success)return reply.code(400).send({error:"Invalid intelligence preferences."});
    const value=parsed.data;
    const result=await pool.query(`
      INSERT INTO intelligence_preferences(id,proactive_enabled,due_soon_days,relationship_insights_enabled,voice_transcription_enabled)
      VALUES('default',coalesce($1,true),coalesce($2,3),coalesce($3,true),coalesce($4,false))
      ON CONFLICT(id) DO UPDATE SET
        proactive_enabled=coalesce($1,intelligence_preferences.proactive_enabled),
        due_soon_days=coalesce($2,intelligence_preferences.due_soon_days),
        relationship_insights_enabled=coalesce($3,intelligence_preferences.relationship_insights_enabled),
        voice_transcription_enabled=coalesce($4,intelligence_preferences.voice_transcription_enabled),
        updated_at=now()
      RETURNING proactive_enabled AS "proactiveEnabled",due_soon_days AS "dueSoonDays",
        relationship_insights_enabled AS "relationshipInsightsEnabled",voice_transcription_enabled AS "voiceTranscriptionEnabled"
    `,[value.proactiveEnabled ?? null,value.dueSoonDays ?? null,value.relationshipInsightsEnabled ?? null,value.voiceTranscriptionEnabled ?? null]);
    return result.rows[0];
  });

  app.post("/api/intelligence/relationships", async (request, reply) => {
    const parsed=selectedChats.safeParse(request.body);
    if(!parsed.success)return reply.code(400).send({error:"Choose between one and twelve conversations."});
    const chatJids=await validateChats(parsed.data.chatJids);
    if(!chatJids)return reply.code(404).send({error:"One or more selected conversations could not be found."});
    return getRelationshipInsights(chatJids);
  });

  app.post("/api/intelligence/conflicts", async (request, reply) => {
    const parsed=selectedChats.safeParse(request.body);
    if(!parsed.success)return reply.code(400).send({error:"Choose between one and twelve conversations."});
    const chatJids=await validateChats(parsed.data.chatJids);
    if(!chatJids)return reply.code(404).send({error:"One or more selected conversations could not be found."});
    const result=await pool.query(`
      SELECT mc.id,mc.chat_jid AS "chatJid",mc.subject_key AS "subjectKey",mc.memory_ids AS "memoryIds",
        mc.explanation,mc.status,mc.created_at AS "createdAt",
        coalesce(json_agg(json_build_object('id',m.id,'subject',m.subject,'fact',m.fact,
          'evidenceMessageIds',m.evidence_message_ids)) FILTER (WHERE m.id IS NOT NULL),'[]'::json) AS memories
      FROM memory_conflicts mc
      LEFT JOIN LATERAL unnest(mc.memory_ids) AS ids(memory_id) ON true
      LEFT JOIN conversation_memories m ON m.id=ids.memory_id
      WHERE mc.chat_jid=ANY($1::text[]) AND mc.status='OPEN'
      GROUP BY mc.id ORDER BY mc.created_at DESC LIMIT 80
    `,[chatJids]);
    return {conflicts:result.rows};
  });

  app.post("/api/intelligence/conflicts/:id/resolve", async (request, reply) => {
    const params=z.object({id:z.coerce.number().int().positive()}).safeParse(request.params);
    const body=z.object({chatJids:z.array(z.string().min(3).max(180)).min(1).max(12),status:z.enum(["RESOLVED","IGNORED"])}).strict().safeParse(request.body);
    if(!params.success||!body.success)return reply.code(400).send({error:"Invalid conflict update."});
    const chatJids=await validateChats(body.data.chatJids);
    if(!chatJids)return reply.code(404).send({error:"One or more selected conversations could not be found."});
    const updated=await pool.query("UPDATE memory_conflicts SET status=$1,resolved_at=now() WHERE id=$2 AND chat_jid=ANY($3::text[]) AND status='OPEN' RETURNING id",[body.data.status,params.data.id,chatJids]);
    if(!updated.rowCount)return reply.code(404).send({error:"That memory conflict was not found."});
    return {success:true,id:params.data.id,status:body.data.status};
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
