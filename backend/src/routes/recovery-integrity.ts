import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "../db/index.js";

export async function registerRecoveryIntegrityRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/recovery/integrity/details", async () => {
    const result = await pool.query(`
      WITH ordered AS (
        SELECT chat_jid, timestamp,
          lag(timestamp) OVER (PARTITION BY chat_jid ORDER BY timestamp) AS previous_at
        FROM messages WHERE timestamp >= now() - interval '90 days'
      ), gaps AS (
        SELECT chat_jid, max(EXTRACT(EPOCH FROM (timestamp - previous_at)))::bigint AS largest_gap_seconds,
          count(*) FILTER (WHERE timestamp - previous_at >= interval '3 days')::int AS large_gap_count,
          (array_agg(previous_at ORDER BY timestamp - previous_at DESC))[1] AS gap_start,
          (array_agg(timestamp ORDER BY timestamp - previous_at DESC))[1] AS gap_end
        FROM ordered GROUP BY chat_jid
      ), attempts AS (
        SELECT DISTINCT ON (chat_jid) chat_jid, status, outcome, source, requested_at, new_message_count, error
        FROM history_recovery_attempts ORDER BY chat_jid, requested_at DESC
      ), account AS (
        SELECT last_disconnected_at, last_connected_at, last_history_sync_at,
          coalesce(last_history_sync_skipped_count,0)::int AS skipped
        FROM account_settings WHERE id='default'
      )
      SELECT c.jid,c.name,c.is_group,count(m.id)::int AS message_count,min(m.timestamp) AS oldest_at,
        max(m.timestamp) AS newest_at,coalesce(g.largest_gap_seconds,0)::bigint AS largest_gap_seconds,
        coalesce(g.large_gap_count,0)::int AS large_gap_count,g.gap_start,g.gap_end,
        a.status,a.outcome,a.source,a.requested_at,a.new_message_count,a.error,
        x.last_disconnected_at,x.last_connected_at,x.last_history_sync_at,x.skipped
      FROM chats c JOIN messages m ON m.chat_jid=c.jid
      LEFT JOIN gaps g ON g.chat_jid=c.jid
      LEFT JOIN attempts a ON a.chat_jid=c.jid
      CROSS JOIN account x
      WHERE m.timestamp >= now() - interval '90 days'
      GROUP BY c.jid,c.name,c.is_group,g.largest_gap_seconds,g.large_gap_count,g.gap_start,g.gap_end,
        a.status,a.outcome,a.source,a.requested_at,a.new_message_count,a.error,
        x.last_disconnected_at,x.last_connected_at,x.last_history_sync_at,x.skipped
      ORDER BY coalesce(g.largest_gap_seconds,0) DESC,max(m.timestamp) DESC LIMIT 250
    `);
    return result.rows.map((row) => {
      const start = row.gap_start ? new Date(row.gap_start).getTime() : 0;
      const end = row.gap_end ? new Date(row.gap_end).getTime() : 0;
      const down = row.last_disconnected_at ? new Date(row.last_disconnected_at).getTime() : 0;
      const up = row.last_connected_at ? new Date(row.last_connected_at).getTime() : 0;
      const downtimeOverlap = Boolean(down && up > down && start <= up && end >= down);
      let status = "HISTORY_NOT_VERIFIED";
      let explanation = "Full-history import is disabled, so the saved timeline cannot prove that older WhatsApp history is complete.";
      if (downtimeOverlap) {
        status = "RENDER_DOWNTIME_OVERLAP";
        explanation = "The largest saved gap overlaps a recorded backend disconnection. This is evidence of a possible missed delivery window, not proof of missing remote messages.";
      } else if (row.status === "REQUESTED" && !row.new_message_count) {
        status = "WAITING_FOR_WHATSAPP";
        explanation = "A recovery request is awaiting history from WhatsApp.";
      } else if (row.outcome === "NO_NEW_MESSAGES") {
        status = "NOT_SUPPLIED_BY_WHATSAPP";
        explanation = "The latest recovery window ended without any new message IDs being returned.";
      } else if (row.skipped > 0 && row.last_history_sync_at &&
        Date.now() - new Date(row.last_history_sync_at).getTime() < 7 * 86400000) {
        status = "BAILEYS_SYNC_SKIPS_OBSERVED";
        explanation = "The latest account-level sync reported skipped payloads. Baileys does not provide enough evidence to attribute every skipped item to this specific chat.";
      } else if (row.outcome === "RECOVERED") {
        status = "PARTIALLY_RECOVERED";
        explanation = "New message IDs were recovered, but completeness is still unverified.";
      }
      return {
        jid: row.jid, name: row.name, isGroup: row.is_group, messageCount: row.message_count,
        oldestAt: row.oldest_at, newestAt: row.newest_at,
        largestGapSeconds: Number(row.largest_gap_seconds), largeGapCount: row.large_gap_count,
        gapStart: row.gap_start, gapEnd: row.gap_end, status, explanation,
        lastOutcome: row.outcome, lastSource: row.source, lastRequestedAt: row.requested_at,
        lastError: row.error, accountSyncSkippedCount: row.skipped
      };
    });
  });

  app.get("/api/recovery/timeline", async (request) => {
    const query = z.object({
      chatJid: z.string().min(3).max(180).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(60)
    }).parse(request.query);
    const result = await pool.query(`
      SELECT * FROM (
        SELECT a.id::text AS id, a.chat_jid, c.name AS chat_name, a.status,
          coalesce(a.outcome,a.status) AS outcome, a.source, a.requested_count,
          a.received_count, a.new_message_count, a.error, a.requested_at AS occurred_at,
          a.completed_at, 'ATTEMPT'::text AS record_type
        FROM history_recovery_attempts a LEFT JOIN chats c ON c.jid=a.chat_jid
        WHERE ($1::text IS NULL OR a.chat_jid=$1)
        UNION ALL
        SELECT ('event-' || e.id)::text AS id, e.chat_jid, c.name AS chat_name,
          e.event_type AS status, e.event_type AS outcome, e.source, 0 AS requested_count,
          e.message_count AS received_count, e.message_count AS new_message_count,
          e.detail AS error, e.occurred_at, NULL::timestamptz AS completed_at,
          'EVENT'::text AS record_type
        FROM history_recovery_events e LEFT JOIN chats c ON c.jid=e.chat_jid
        WHERE ($1::text IS NULL OR e.chat_jid=$1)
      ) history
      ORDER BY occurred_at DESC LIMIT $2
    `, [query.chatJid ?? null, query.limit]);
    return result.rows;
  });

  app.get("/api/recovery/conversation-timeline", async (request, reply) => {
    const query = z.object({
      chatJid: z.string().min(3).max(180),
      days: z.coerce.number().int().min(7).max(180).default(90)
    }).safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "Choose a valid conversation and timeline range." });
    const { chatJid, days } = query.data;
    const [chat, daily, gaps] = await Promise.all([
      pool.query("SELECT jid,name,is_group FROM chats WHERE jid=$1", [chatJid]),
      pool.query(`
        WITH daily AS (
          SELECT date_trunc('day',timestamp) AS day, count(*)::int AS message_count
          FROM messages
          WHERE chat_jid=$1 AND timestamp >= now()-($2::int * interval '1 day')
          GROUP BY date_trunc('day',timestamp)
        )
        SELECT calendar.day, coalesce(daily.message_count,0)::int AS message_count
        FROM generate_series(
          date_trunc('day',now()-($2::int * interval '1 day')),
          date_trunc('day',now()), interval '1 day'
        ) AS calendar(day)
        LEFT JOIN daily ON daily.day=calendar.day
        ORDER BY calendar.day ASC
      `, [chatJid,days]),
      pool.query(`
        WITH ordered AS (
          SELECT timestamp, lag(timestamp) OVER (ORDER BY timestamp) AS previous_at
          FROM messages
          WHERE chat_jid=$1 AND timestamp >= now()-($2::int * interval '1 day')
        )
        SELECT previous_at AS gap_start, timestamp AS gap_end,
          extract(epoch FROM (timestamp-previous_at))::bigint AS gap_seconds
        FROM ordered
        WHERE previous_at IS NOT NULL AND timestamp-previous_at >= interval '3 days'
        ORDER BY gap_seconds DESC LIMIT 40
      `, [chatJid,days])
    ]);
    if (!chat.rowCount) return reply.code(404).send({ error: "Conversation not found." });
    return { chat: chat.rows[0], days, daily: daily.rows, gaps: gaps.rows };
  });

  app.get("/api/recovery/inbound-health", async () => {
    const [counts, failures, queue, sync, connection] = await Promise.all([
      pool.query(`
        SELECT count(*)::int AS observed,
          count(*) FILTER (WHERE status='QUEUED')::int AS queued,
          count(*) FILTER (WHERE status='HANDLED')::int AS handled,
          count(*) FILTER (WHERE status='FAILED')::int AS failed,
          count(*) FILTER (WHERE status='REJECTED')::int AS rejected,
          count(*) FILTER (WHERE received_at >= now()-interval '24 hours')::int AS observed_24h
        FROM inbound_message_receipts
      `),
      pool.query(`
        SELECT chat_jid,status,source,received_at,last_error
        FROM inbound_message_receipts
        WHERE status IN ('FAILED','REJECTED')
        ORDER BY received_at DESC LIMIT 20
      `),
      pool.query(`
        SELECT count(*) FILTER (WHERE status='PENDING')::int AS pending,
          count(*) FILTER (WHERE status='PROCESSING')::int AS processing,
          count(*) FILTER (WHERE status='FAILED')::int AS terminal_failed,
          min(created_at) FILTER (WHERE status='PENDING') AS oldest_pending_at
        FROM message_jobs
      `),
      pool.query(`
        SELECT source,sync_type,received_count,eligible_count,inserted_count,skipped_count,skip_reasons,occurred_at
        FROM history_sync_batches ORDER BY occurred_at DESC LIMIT 5
      `),
      pool.query("SELECT last_disconnected_at,last_connected_at,last_history_sync_at,last_history_sync_skipped_count FROM account_settings WHERE id='default'")
    ]);
    return {
      receipts: counts.rows[0] ?? {}, queue: queue.rows[0] ?? {}, failures: failures.rows,
      sync: sync.rows, connection: connection.rows[0] ?? {}
    };
  });

  app.get("/api/recovery/analytics", async () => {
    const result = await pool.query(`
      SELECT count(*)::int AS attempts,
        count(*) FILTER (WHERE outcome='RECOVERED')::int AS successful_attempts,
        count(*) FILTER (WHERE outcome='NO_NEW_MESSAGES')::int AS empty_attempts,
        count(*) FILTER (WHERE status='FAILED' OR outcome='FAILED')::int AS failed_attempts,
        coalesce(sum(new_message_count),0)::int AS recovered_messages,
        count(DISTINCT chat_jid) FILTER (WHERE outcome='RECOVERED')::int AS chats_recovered
      FROM history_recovery_attempts WHERE requested_at >= now()-interval '30 days'
    `);
    const repeat = await pool.query(`
      SELECT c.jid,c.name,count(*) FILTER (WHERE a.outcome IN ('NO_NEW_MESSAGES','FAILED') OR a.status='FAILED')::int AS unsuccessful_attempts,
        count(*) FILTER (WHERE a.outcome='RECOVERED')::int AS successful_attempts,
        coalesce(sum(a.new_message_count),0)::int AS recovered_messages
      FROM history_recovery_attempts a JOIN chats c ON c.jid=a.chat_jid
      WHERE a.requested_at >= now()-interval '30 days'
      GROUP BY c.jid,c.name
      HAVING count(*) FILTER (WHERE a.outcome IN ('NO_NEW_MESSAGES','FAILED') OR a.status='FAILED') >= 2
      ORDER BY unsuccessful_attempts DESC,successful_attempts ASC LIMIT 20
    `);
    return { summary: result.rows[0] ?? {}, repeatLoss: repeat.rows };
  });
}
