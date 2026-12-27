import { describe, expect, it } from "vitest";
import { withAIConcurrency } from "./limit.js";

describe("AI concurrency gate", () => {
  it("never runs more than two model calls at once", async () => {
    let active = 0;
    let peak = 0;
    const tasks = Array.from({ length: 8 }, () => withAIConcurrency(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
    }));
    await Promise.all(tasks);
    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBe(2);
  });
});
