export function messageRetentionCutoff(days: number, now = new Date()): Date {
  const boundedDays = Math.max(1, Math.min(3650, Math.trunc(days)));
  return new Date(now.getTime() - boundedDays * 24 * 60 * 60 * 1000);
}
