import { describe, expect, it } from "vitest";
import { DEVICE_SESSION_TTL_MS, deviceSessionExpiry } from "./device-session.js";

describe("deviceSessionExpiry", () => {
  it("sets a 30-day expiry from the supplied activity time", () => {
    const now = new Date("2026-12-27T12:00:00.000Z");
    expect(deviceSessionExpiry(now).toISOString()).toBe("2027-01-26T12:00:00.000Z");
  });

  it("uses a fixed 30-day inactivity window", () => {
    expect(DEVICE_SESSION_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });
});
