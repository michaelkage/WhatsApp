import { createHash } from "node:crypto";
import { pool } from "../db/index.js";

function key(parts: string[]): string {
  return createHash("sha256").update(parts.map((part) => part.toLowerCase().replace(/\s+/g, " ").trim()).join("|")).digest("hex");
}

export async function runIntelligenceMaintenance(): Promise<{ notifications: number; duplicatesMerged: number; conflictsFound: number; memoriesDecayed: number; relationshipSnapshots: number; memoriesPruned: number }> {
  const preferences = await pool.query<{ proactive_enabled: boolean; due_soon_days: number; relationship_insights_enabled: boolean }>(
    "SELECT proactive_enabled, due_soon_days, relationship_insights_enabled FROM intelligence_preferences WHERE id='default'"
  );
  const prefs = preferences.rows[0] ?? { proactive_enabled: true, due_soon_days: 3, relationship_insights_enabled: true };
  let notifications = 0, duplicatesMerged = 0, conflictsFound = 0, memoriesDecayed = 0, relationshipSnapshots = 0, memoriesPruned = 0;

  const decay = await pool.query(`
    UPDATE conversation_memories
    SET confidence = greatest(1, confidence - greatest(1, floor(extract(epoch FROM (now()-confidence_updated_at))/86400/45)::int)),
        confidence_updated_at = now(), updated_at = now()
    WHERE is_pinned=false AND user_edited=false AND confidence > 1
      AND confidence_updated_at < now() - interval '45 days'
    RETURNING id
  `);
  memoriesDecayed = decay.rowCount ?? 0;

  const pruned = await pool.query(`
    DELETE FROM conversation_memories
    WHERE confidence=1 AND is_pinned=false AND user_edited=false
      AND coalesce(last_confirmed_at,last_observed_at,updated_at) < now()-interval '365 days'
    RETURNING id
  `);
  memoriesPruned = pruned.rowCount ?? 0;

  const duplicateClient = await pool.connect();
  try {
    await duplicateClient.query("BEGIN");
    const duplicates = await duplicateClient.query(`
      WITH ranked AS (
        SELECT id, chat_jid, subject, category, fact,
          first_value(id) OVER (PARTITION BY chat_jid, lower(trim(subject)), category, lower(regexp_replace(trim(fact),'\\s+',' ','g')) ORDER BY is_pinned DESC, user_edited DESC, confidence DESC, updated_at DESC) AS keep_id,
          row_number() OVER (PARTITION BY chat_jid, lower(trim(subject)), category, lower(regexp_replace(trim(fact),'\\s+',' ','g')) ORDER BY is_pinned DESC, user_edited DESC, confidence DESC, updated_at DESC) AS position
        FROM conversation_memories WHERE duplicate_of IS NULL
      )
      UPDATE conversation_memories m SET duplicate_of=r.keep_id
      FROM ranked r WHERE m.id=r.id AND r.position>1 AND m.duplicate_of IS NULL
      RETURNING m.id, r.keep_id
    `);
    for (const duplicate of duplicates.rows) {
      await duplicateClient.query(`
        UPDATE conversation_memories target SET
          evidence_message_ids=ARRAY(SELECT DISTINCT unnest(array_cat(target.evidence_message_ids, source.evidence_message_ids))),
          confidence=greatest(target.confidence,source.confidence), updated_at=now()
        FROM conversation_memories source WHERE target.id=$1 AND source.id=$2
      `, [duplicate.keep_id, duplicate.id]);
      await duplicateClient.query("DELETE FROM conversation_memories WHERE id=$1", [duplicate.id]);
      duplicatesMerged++;
    }
    await duplicateClient.query("COMMIT");
  } catch (error) {
    await duplicateClient.query("ROLLBACK");
    throw error;
  } finally {
    duplicateClient.release();
  }

  const conflictGroups = await pool.query<{ chat_jid: string; subject_key: string; ids: number[]; facts: string[] }>(`
    SELECT m.chat_jid, lower(regexp_replace(trim(m.subject),'\\s+',' ','g')) || ' · ' || m.category AS subject_key,
      array_agg(m.id ORDER BY m.updated_at DESC) AS ids, array_agg(m.fact ORDER BY m.updated_at DESC) AS facts
    FROM conversation_memories m
    INNER JOIN intelligence_scopes scope ON scope.chat_jid=m.chat_jid AND scope.enabled=true
    WHERE m.duplicate_of IS NULL AND m.user_edited=false
    GROUP BY m.chat_jid, lower(regexp_replace(trim(m.subject),'\\s+',' ','g')), m.category
    HAVING count(*) > 1 AND count(DISTINCT lower(trim(fact))) > 1
  `);
  for (const group of conflictGroups.rows) {
    const explanation = "Different saved statements exist for this subject. Review the linked evidence before deciding whether the information changed or one extraction is incorrect.";
    const result = await pool.query(`
      INSERT INTO memory_conflicts(chat_jid,subject_key,memory_ids,explanation)
      VALUES ($1,$2,$3::bigint[],$4)
      ON CONFLICT(chat_jid,subject_key,status) DO UPDATE SET memory_ids=EXCLUDED.memory_ids, explanation=EXCLUDED.explanation
      RETURNING id
    `, [group.chat_jid, group.subject_key, group.ids, explanation]);
    conflictsFound += result.rowCount ?? 0;
    if (prefs.proactive_enabled) {
      await pool.query(`
        INSERT INTO intelligence_notifications(chat_jid,notification_key,kind,severity,title,detail)
        VALUES ($1,$2,'MEMORY_CONFLICT','ATTENTION','Conflicting memory needs a review',$3)
        ON CONFLICT(notification_key) DO NOTHING
      `, [group.chat_jid, "memory-conflict:"+group.chat_jid+":"+key([group.subject_key]), explanation]);
    }
  }

  if (prefs.proactive_enabled) {
    const due = await pool.query<{ id: number; chat_jid: string; description: string; due_at: Date; owner_name: string | null; status: string }>(`
      SELECT t.id,t.chat_jid,t.description,t.due_at,t.owner_name,t.status
      FROM tracked_commitments t
      INNER JOIN intelligence_scopes scope ON scope.chat_jid=t.chat_jid AND scope.enabled=true
      WHERE t.status='OPEN' AND t.due_at IS NOT NULL AND t.due_at <= now() + ($1::int * interval '1 day')
      ORDER BY due_at ASC LIMIT 100
    `, [prefs.due_soon_days]);
    for (const item of due.rows) {
      const overdue = item.due_at.getTime() < Date.now();
      const dateKey = item.due_at.toISOString().slice(0,10);
      const kind = overdue ? "COMMITMENT_OVERDUE" : "COMMITMENT_DUE_SOON";
      const detail = (item.owner_name ? item.owner_name + ": " : "") + item.description + (overdue ? " · Due " : " · Due ") + dateKey;
      const inserted = await pool.query(`
        INSERT INTO intelligence_notifications(chat_jid,notification_key,kind,severity,title,detail,evidence_message_ids,commitment_id)
        SELECT $1,$2,$3,$4,$5,$6,evidence_message_ids,id FROM tracked_commitments WHERE id=$7
        ON CONFLICT(notification_key) DO NOTHING RETURNING id
      `, [item.chat_jid, "commitment:"+item.id+":"+kind+":"+dateKey, kind, overdue ? "URGENT" : "ATTENTION",
        overdue ? "A promise is overdue" : "A promise is coming due", detail, item.id]);
      notifications += inserted.rowCount ?? 0;
    }

    const developments = await pool.query<{ id: number; chat_jid: string; title: string; detail: string; evidence_message_ids: string[]; event_at: Date }>(`
      SELECT e.id,e.chat_jid,e.title,e.detail,e.evidence_message_ids,e.event_at
      FROM conversation_timeline e
      INNER JOIN intelligence_scopes scope ON scope.chat_jid=e.chat_jid AND scope.enabled=true
      WHERE e.importance >= 4 AND e.event_at >= now()-interval '36 hours'
        AND NOT EXISTS (SELECT 1 FROM chats c WHERE c.jid=e.chat_jid AND (c.is_muted=true OR c.is_archived=true))
      ORDER BY e.importance DESC,e.event_at DESC LIMIT 60
    `);
    for (const event of developments.rows) {
      const inserted = await pool.query(`
        INSERT INTO intelligence_notifications(chat_jid,notification_key,kind,severity,title,detail,evidence_message_ids)
        VALUES ($1,$2,'IMPORTANT_DEVELOPMENT','INFO',$3,$4,$5::text[])
        ON CONFLICT(notification_key) DO NOTHING RETURNING id
      `, [event.chat_jid, "timeline:"+event.id, event.title, event.detail, event.evidence_message_ids]);
      notifications += inserted.rowCount ?? 0;
    }
  }

  if (prefs.relationship_insights_enabled) {
    const people = await pool.query<{ chat_jid: string; person_key: string; person_jid: string | null; person_name: string; recurring_topics: string[]; responsibilities: string[]; evidence_message_ids: string[] }>(
      "SELECT p.chat_jid,p.person_key,p.person_jid,p.person_name,p.recurring_topics,p.responsibilities,p.evidence_message_ids FROM people_profiles p INNER JOIN intelligence_scopes s ON s.chat_jid=p.chat_jid AND s.enabled=true"
    );
    for (const person of people.rows) {
      const evidence = person.evidence_message_ids.slice(-40);
      const count = await pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM messages
         WHERE chat_jid=$1 AND (($2::text IS NOT NULL AND sender_jid=$2) OR ($2::text IS NULL AND sender_name=$3))
           AND timestamp >= now()-interval '30 days'`,
        [person.chat_jid,person.person_jid,person.person_name]
      );
      const snapshot = await pool.query(`
        INSERT INTO relationship_observations(chat_jid,person_key,observed_at,message_count,topic_snapshot,responsibility_snapshot,evidence_message_ids)
        VALUES ($1,$2,current_date,$3,$4::text[],$5::text[],$6::text[])
        ON CONFLICT(chat_jid,person_key,observed_at) DO UPDATE SET
          message_count=EXCLUDED.message_count,topic_snapshot=EXCLUDED.topic_snapshot,
          responsibility_snapshot=EXCLUDED.responsibility_snapshot,evidence_message_ids=EXCLUDED.evidence_message_ids
        RETURNING id
      `, [person.chat_jid,person.person_key,Number(count.rows[0]?.count ?? 0),person.recurring_topics,person.responsibilities,evidence]);
      relationshipSnapshots += snapshot.rowCount ?? 0;
    }

    if (prefs.proactive_enabled) {
      const shifts = await pool.query<{chat_jid:string;person_key:string;person_name:string;recent:number;previous:number;evidence_message_ids:string[]}>(
        `SELECT p.chat_jid,p.person_key,p.person_name,p.evidence_message_ids,
          recent.message_count AS recent,previous.message_count AS previous
         FROM people_profiles p
         INNER JOIN intelligence_scopes s ON s.chat_jid=p.chat_jid AND s.enabled=true
         CROSS JOIN LATERAL (
           SELECT count(*)::int AS message_count FROM messages m
           WHERE m.chat_jid=p.chat_jid AND ((p.person_jid IS NOT NULL AND m.sender_jid=p.person_jid) OR (p.person_jid IS NULL AND m.sender_name=p.person_name))
             AND m.timestamp >= now()-interval '14 days'
         ) recent
         CROSS JOIN LATERAL (
           SELECT count(*)::int AS message_count FROM messages m
           WHERE m.chat_jid=p.chat_jid AND ((p.person_jid IS NOT NULL AND m.sender_jid=p.person_jid) OR (p.person_jid IS NULL AND m.sender_name=p.person_name))
             AND m.timestamp >= now()-interval '28 days' AND m.timestamp < now()-interval '14 days'
         ) previous
         WHERE recent.message_count >= 5 AND previous.message_count >= 5
           AND abs(recent.message_count-previous.message_count)::numeric/previous.message_count >= 0.7
         LIMIT 80`
      );
      for (const shift of shifts.rows) {
        const increased=shift.recent>shift.previous;
        const change=Math.round(Math.abs(shift.recent-shift.previous)/shift.previous*100);
        const direction=increased?"increased":"decreased";
        const week=(await pool.query<{week:string}>("SELECT date_trunc('week',now())::date::text AS week")).rows[0]?.week ?? new Date().toISOString().slice(0,10);
        await pool.query(`
          INSERT INTO intelligence_notifications(chat_jid,notification_key,kind,severity,title,detail,evidence_message_ids)
          VALUES ($1,$2,'RELATIONSHIP_SHIFT','INFO',$3,$4,$5::text[])
          ON CONFLICT(notification_key) DO NOTHING
        `,[shift.chat_jid,"relationship:"+shift.chat_jid+":"+shift.person_key+":"+week,
          "Conversation activity changed",
          "Message activity from "+shift.person_name+" "+direction+" by "+change+"% compared with the previous 14 days ("+shift.previous+" to "+shift.recent+" messages). This is an activity observation, not an interpretation of intent.",
          shift.evidence_message_ids.slice(-12)]);
      }
    }
  }
  return { notifications, duplicatesMerged, conflictsFound, memoriesDecayed, relationshipSnapshots, memoriesPruned };
}

export async function getRelationshipInsights(chatJids: string[]) {
  const people = await pool.query(`
    SELECT p.id,p.chat_jid AS "chatJid",c.name AS "chatName",p.person_jid AS "personJid",
      p.person_name AS "personName",p.recurring_topics AS "recurringTopics",
      p.responsibilities,p.evidence_message_ids AS "evidenceMessageIds",
      p.observed_from AS "observedFrom",p.observed_to AS "observedTo",
      coalesce(recent.message_count,0)::int AS "recentMessages",
      coalesce(previous.message_count,0)::int AS "previousMessages",
      CASE WHEN coalesce(previous.message_count,0)=0 THEN NULL
        ELSE round((recent.message_count-previous.message_count)::numeric/previous.message_count*100)::int END AS "activityChangePercent"
    FROM people_profiles p JOIN chats c ON c.jid=p.chat_jid
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS message_count FROM messages m
      WHERE m.chat_jid=p.chat_jid AND (m.sender_jid=p.person_jid OR (p.person_jid IS NULL AND m.sender_name=p.person_name))
        AND m.timestamp >= now()-interval '14 days'
    ) recent ON true
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS message_count FROM messages m
      WHERE m.chat_jid=p.chat_jid AND (m.sender_jid=p.person_jid OR (p.person_jid IS NULL AND m.sender_name=p.person_name))
        AND m.timestamp >= now()-interval '28 days' AND m.timestamp < now()-interval '14 days'
    ) previous ON true
    WHERE p.chat_jid=ANY($1::text[])
    ORDER BY recent.message_count DESC,p.updated_at DESC LIMIT 100
  `, [chatJids]);
  const ids=[...new Set(people.rows.flatMap((person:any)=>person.evidenceMessageIds ?? []))].slice(0,300);
  const sources=ids.length ? await pool.query(`
    SELECT m.id AS "messageId",m.chat_jid AS "chatJid",c.name AS "chatName",
      m.sender_name AS "senderName",m.timestamp,m.content AS excerpt
    FROM messages m JOIN chats c ON c.jid=m.chat_jid
    WHERE m.chat_jid=ANY($1::text[]) AND m.id=ANY($2::text[])
  `,[chatJids,ids]) : {rows:[]};
  return { people:people.rows, sources:sources.rows };
}

export async function getNotifications(limit=80, chatJids?:string[]) {
  const result=await pool.query(`
    SELECT n.id,n.chat_jid AS "chatJid",c.name AS "chatName",n.kind,n.severity,n.title,n.detail,
      n.evidence_message_ids AS "evidenceMessageIds",n.commitment_id AS "commitmentId",
      n.created_at AS "createdAt",n.read_at AS "readAt"
    FROM intelligence_notifications n LEFT JOIN chats c ON c.jid=n.chat_jid
    WHERE n.dismissed_at IS NULL AND ($2::text[] IS NULL OR n.chat_jid=ANY($2::text[])) ORDER BY n.created_at DESC LIMIT $1
  `,[Math.max(1,Math.min(limit,100)),chatJids?.length?chatJids:null]);
  return { notifications:result.rows, unread:result.rows.filter((item:any)=>!item.readAt).length };
}
