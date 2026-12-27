import { lt } from "drizzle-orm";
import { db } from "../db/index.js";
import { messages } from "../db/schema.js";

export async function pruneOldMessages(): Promise<number> {
  const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const removed = await db.delete(messages).where(lt(messages.timestamp, cutoff)).returning({ id: messages.id });
  return removed.length;
}
