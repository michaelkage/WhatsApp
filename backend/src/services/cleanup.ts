import { lt } from "drizzle-orm";
import { db } from "../db/index.js";
import { accountSettings, messages } from "../db/schema.js";

export function messageRetentionCutoff(days: number, now = new Date()): Date {
  const boundedDays = Math.max(1, Math.min(3650, Math.trunc(days)));
  return new Date(now.getTime() - boundedDays * 24 * 60 * 60 * 1000);
}

export async function pruneOldMessages(): Promise<number> {
  const [settings] = await db.select({ days: accountSettings.messageRetentionDays }).from(accountSettings).limit(1);
  const cutoff = messageRetentionCutoff(settings?.days ?? 7);
  const removed = await db.delete(messages).where(lt(messages.timestamp, cutoff)).returning({ id: messages.id });
  return removed.length;
}
