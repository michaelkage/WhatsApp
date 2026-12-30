import { describe, expect, it } from "vitest";
import { DEVICE_SESSION_REFRESH_INTERVAL_MS, DEVICE_SESSION_TTL_MS, deviceSessionExpiry } from "./device-session.js";

describe("deviceSessionExpiry", () => {
  it("sets a 30-day expiry from the supplied activity time", () => {
    const now = new Date("2026-12-27T12:00:00.000Z");
    expect(deviceSessionExpiry(now).toISOString()).toBe("2027-01-26T12:00:00.000Z");
  });

  it("refreshes activity at most once every five minutes", () => {
    expect(DEVICE_SESSION_REFRESH_INTERVAL_MS).toBe(5 * 60 * 1000);
  });

  it("uses a fixed 30-day inactivity window", () => {
    expect(DEVICE_SESSION_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });
});
