import { describe, expect, it } from "vitest";
import { replyVoice, resolveReplyTone, resolveSummaryTone, summaryVoice } from "./personality.js";

describe("AI personality presets", () => {
  it("uses the lively casual summary voice by default", () => {
    expect(summaryVoice(resolveSummaryTone(undefined), true)).toMatch(/socially aware friend/i);
  });
  it("keeps factual summaries neutral when personality is disabled", () => {
    const voice = summaryVoice("PLAYFUL", false);
    expect(voice).toMatch(/neutral/i);
    expect(voice).toMatch(/Avoid jokes/i);
    expect(voice).not.toMatch(/banter/i);
  });
  it("resolves unsupported stored values to safe defaults", () => {
    expect(resolveSummaryTone("wild")).toBe("CASUAL");
    expect(resolveReplyTone("wild")).toBe("FRIENDLY");
  });
  it("keeps playful replies light without flirting on the owner's behalf", () => {
    const voice = replyVoice("PLAYFUL", true);
    expect(voice).toMatch(/good-natured humour/i);
    expect(voice).toMatch(/Never force jokes, flirt on the owner's behalf/i);
  });
  it("supports a plain reply style when personality is disabled", () => {
    expect(replyVoice("WARM", false)).toMatch(/neutral/i);
  });
});
