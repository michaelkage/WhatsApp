import { describe, expect, it } from "vitest";
import { isRetryableAIError } from "./retry-policy.js";

describe("AI provider retry classification", () => {
  it("retries rate limits and transient server failures", () => {
    expect(isRetryableAIError(Object.assign(new Error("rate limited"), { statusCode: 429 }))).toBe(true);
    expect(isRetryableAIError(Object.assign(new Error("server error"), { status: 503 }))).toBe(true);
    expect(isRetryableAIError(new Error("ECONNRESET"))).toBe(true);
  });

  it("does not retry ordinary client errors or unrelated failures", () => {
    expect(isRetryableAIError(Object.assign(new Error("invalid request"), { statusCode: 400 }))).toBe(false);
    expect(isRetryableAIError(new Error("invalid API key"))).toBe(false);
    expect(isRetryableAIError("not an Error")).toBe(false);
  });
});
