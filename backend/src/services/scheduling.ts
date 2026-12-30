/** Advance a recurring schedule while preserving its original calendar-day anchor. */
export function nextScheduledOccurrence(previous: Date, recurrence: string, after = new Date(), anchorDay = previous.getUTCDate()): Date {
  if (!Number.isFinite(previous.getTime()) || !Number.isFinite(after.getTime())) throw new Error("Invalid recurrence date.");
  if (!["DAILY", "WEEKLY", "MONTHLY"].includes(recurrence)) throw new Error("Unsupported recurrence.");
  if (!Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 31) throw new Error("Invalid recurrence anchor day.");
  const next = new Date(previous);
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
