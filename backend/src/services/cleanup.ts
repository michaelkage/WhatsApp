import { lt } from "drizzle-orm";
import { db } from "../db/index.js";
import { accountSettings, messages } from "../db/schema.js";

import { messageRetentionCutoff } from "./retention.js";

export async function pruneOldMessages(): Promise<number> {
  const [settings] = await db.select({ days: accountSettings.messageRetentionDays }).from(accountSettings).limit(1);
  const cutoff = messageRetentionCutoff(settings?.days ?? 7);
  const removed = await db.delete(messages).where(lt(messages.timestamp, cutoff)).returning({ id: messages.id });
  return removed.length;
}
