/** Advance to the next future recurrence, skipping missed slots after an outage. */
export function nextScheduledOccurrence(previous: Date, recurrence: string, after = new Date()): Date {
  if (!["DAILY", "WEEKLY", "MONTHLY"].includes(recurrence)) throw new Error("Unsupported recurrence.");
  const next = new Date(previous);
  const anchorDay = previous.getUTCDate();
  let guard = 0;
  do {
    if (recurrence === "DAILY") next.setUTCDate(next.getUTCDate() + 1);
    else if (recurrence === "WEEKLY") next.setUTCDate(next.getUTCDate() + 7);
    else {
      next.setUTCDate(1);
      next.setUTCMonth(next.getUTCMonth() + 1);
      const lastDay = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
      next.setUTCDate(Math.min(anchorDay, lastDay));
    }
    if (++guard > 500) throw new Error("Recurrence horizon exceeded.");
  } while (next.getTime() <= after.getTime());
  return next;
}
