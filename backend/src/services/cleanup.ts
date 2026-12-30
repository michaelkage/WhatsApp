import { inArray, lt } from "drizzle-orm";
import { db } from "../db/index.js";
import { accountSettings, aiActivity, aiOutputs, messageReactions, messages } from "../db/schema.js";

import { messageRetentionCutoff } from "./retention.js";

/** Remove expired message records and every message-scoped artifact in one transaction. */
export async function pruneOldMessages(): Promise<number> {
  const [settings] = await db.select({ days: accountSettings.messageRetentionDays }).from(accountSettings).limit(1);
  const cutoff = messageRetentionCutoff(settings?.days ?? 7);
  return db.transaction(async (tx) => {
    const expiredMessageIds = tx.select({ id: messages.id }).from(messages).where(lt(messages.timestamp, cutoff));
    await tx.delete(messageReactions).where(inArray(messageReactions.messageId, expiredMessageIds));
    await tx.delete(aiActivity).where(inArray(aiActivity.triggerMessageId, expiredMessageIds));
    await tx.delete(aiOutputs).where(inArray(aiOutputs.triggerMessageId, expiredMessageIds));
    const removed = await tx.delete(messages).where(lt(messages.timestamp, cutoff)).returning({ id: messages.id });
    return removed.length;
  });
}
