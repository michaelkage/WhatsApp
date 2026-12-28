import { describe, expect, it } from "vitest";
import { getOutboundDisposition, hasConfirmedWhatsAppMessageId } from "./delivery-state.js";

describe("outbound delivery recovery policy", () => {
  const now = new Date("2026-12-27T20:00:00.000Z");
  it("returns the already-sent result without another send", () => {
    expect(getOutboundDisposition("SENT", new Date(now.getTime() - 60_000), now)).toBe("ALREADY_SENT");
  });
  it("never automatically retries uncertain delivery", () => {
    expect(getOutboundDisposition("UNCERTAIN", new Date(now.getTime() - 60_000), now)).toBe("NEEDS_REVIEW");
  });
  it("waits while another worker has a fresh claim", () => {
    expect(getOutboundDisposition("PROCESSING", new Date(now.getTime() - 30_000), now)).toBe("IN_PROGRESS");
  });
  it("moves abandoned claims to manual review instead of resending", () => {
    expect(getOutboundDisposition("PROCESSING", new Date(now.getTime() - 6 * 60_000), now)).toBe("NEEDS_REVIEW");
  });
  it("allows a pending, never-submitted record to be claimed", () => {
    expect(getOutboundDisposition("PENDING", new Date(now.getTime() - 60_000), now)).toBe("CLAIM");
  });
});

describe("WhatsApp send acknowledgement", () => {
  it("requires a real WhatsApp message ID before marking delivery confirmed", () => {
    expect(hasConfirmedWhatsAppMessageId("3EB0ABC")).toBe(true);
    expect(hasConfirmedWhatsAppMessageId(null)).toBe(false);
    expect(hasConfirmedWhatsAppMessageId(undefined)).toBe(false);
    expect(hasConfirmedWhatsAppMessageId("   ")).toBe(false);
  });
});
