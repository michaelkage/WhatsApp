import { describe, expect, it } from "vitest";
import { sanitizeAIOutput, validateAIRequest } from "./output.js";

describe("AI output boundary", () => {
  it("normalizes line endings, removes null bytes and trims whitespace", () => {
    expect(sanitizeAIOutput("  Hello\r\n\0world  ")).toBe("Hello\nworld");
  });
  it("rejects empty and oversized provider output", () => {
    expect(() => sanitizeAIOutput(" \n ")).toThrow(/empty response/i);
    expect(() => sanitizeAIOutput("x".repeat(32_001))).toThrow(/safe output limit/i);
    expect(() => sanitizeAIOutput(null)).toThrow(/invalid response/i);
  });
  it("bounds prompts and output token requests", () => {
    expect(() => validateAIRequest({ instructions: "rules", prompt: "context", maxOutputTokens: 700 })).not.toThrow();
    expect(() => validateAIRequest({ instructions: "", prompt: "context", maxOutputTokens: 700 })).toThrow();
    expect(() => validateAIRequest({ instructions: "rules", prompt: "x".repeat(250_001), maxOutputTokens: 700 })).toThrow();
    expect(() => validateAIRequest({ instructions: "rules", prompt: "context", maxOutputTokens: 4_001 })).toThrow();
  });
});
