import { describe, expect, it } from "vitest";
import { messageRetentionCutoff } from "./retention.js";

describe("messageRetentionCutoff", () => {
  it("keeps exactly the configured number of days", () => {
    const now = new Date("2026-12-27T12:00:00.000Z");
    expect(messageRetentionCutoff(14, now).toISOString()).toBe("2026-12-13T12:00:00.000Z");
  });

  it("bounds invalid retention values to the supported range", () => {
    const now = new Date("2026-12-27T12:00:00.000Z");
    expect(messageRetentionCutoff(0, now).toISOString()).toBe("2026-12-26T12:00:00.000Z");
    expect(messageRetentionCutoff(99999, now).toISOString()).toBe("2016-12-29T12:00:00.000Z");
  });
});
