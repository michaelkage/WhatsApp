export const DEVICE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const DEVICE_SESSION_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

/** A device session remains valid for 30 days after its most recent activity. */
export function deviceSessionExpiry(now = new Date()): Date {
  return new Date(now.getTime() + DEVICE_SESSION_TTL_MS);
}
