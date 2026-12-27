import { describe, expect, it } from "vitest";
import { nextScheduledOccurrence } from "./scheduling.js";
describe("scheduled recurrence", () => {
  it("skips missed daily slots", () => {
    expect(nextScheduledOccurrence(new Date("2026-12-20T09:00:00Z"), "DAILY", new Date("2026-12-23T10:00:00Z")).toISOString()).toBe("2026-12-24T09:00:00.000Z");
  });
  it("preserves weekly cadence", () => {
    expect(nextScheduledOccurrence(new Date("2026-12-01T12:00:00Z"), "WEEKLY", new Date("2026-12-16T12:00:00Z")).toISOString()).toBe("2026-12-22T12:00:00.000Z");
  });
  it("clamps month ends", () => {
    expect(nextScheduledOccurrence(new Date("2026-01-31T08:00:00Z"), "MONTHLY", new Date("2026-03-01T00:00:00Z")).toISOString()).toBe("2026-03-31T08:00:00.000Z");
  });
});
