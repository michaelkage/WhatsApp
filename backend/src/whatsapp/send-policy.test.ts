import { describe, expect, it } from "vitest";
import { evaluateSendPolicy } from "./send-policy.js";

describe("outbound message policy", () => {
  it("allows a connected user to send a direct message manually", () => {
    expect(evaluateSendPolicy({ intent: "MANUAL", isGroup: false, connected: true })).toEqual({ allowed: true });
  });

  it("requires verified group send permission for manual messages", () => {
    expect(evaluateSendPolicy({ intent: "MANUAL", isGroup: true, canSend: false, connected: true })).toMatchObject({ allowed: false, status: 403 });
    expect(evaluateSendPolicy({ intent: "MANUAL", isGroup: true, canSend: true, connected: true })).toEqual({ allowed: true });
  });

  it("allows AI suggestions only for incoming direct messages", () => {
    expect(evaluateSendPolicy({ intent: "AI_REPLY", isGroup: false, incomingMessage: true, connected: true })).toEqual({ allowed: true });
    expect(evaluateSendPolicy({ intent: "AI_REPLY", isGroup: true, incomingMessage: true, connected: true })).toMatchObject({ allowed: false, status: 403 });
    expect(evaluateSendPolicy({ intent: "AI_REPLY", isGroup: false, incomingMessage: false, connected: true })).toMatchObject({ allowed: false, status: 403 });
  });

  it("requires explicit per-chat opt-in for automatic replies", () => {
    const base = { intent: "AUTO_REPLY" as const, isGroup: false, incomingMessage: true, connected: true, replyMode: "AUTO_REPLY" as const };
    expect(evaluateSendPolicy(base)).toEqual({ allowed: true });
    expect(evaluateSendPolicy({ ...base, isMuted: true })).toMatchObject({ allowed: false, status: 403 });
    expect(evaluateSendPolicy({ ...base, replyMode: "DRAFT_ONLY" })).toMatchObject({ allowed: false, status: 403 });
    expect(evaluateSendPolicy({ ...base, isGroup: true })).toMatchObject({ allowed: false, status: 403 });
  });

  it("allows scheduling while offline but rechecks connectivity at delivery", () => {
    expect(evaluateSendPolicy({ intent: "SCHEDULED", isGroup: false, connected: false, phase: "CREATE" })).toEqual({ allowed: true });
    expect(evaluateSendPolicy({ intent: "SCHEDULED", isGroup: false, connected: false, phase: "DELIVER" })).toMatchObject({ allowed: false, status: 503 });
    expect(evaluateSendPolicy({ intent: "SCHEDULED", isGroup: true, canSend: false, connected: false, phase: "CREATE" })).toMatchObject({ allowed: false, status: 403 });
  });
});
