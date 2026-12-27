import { describe, expect, it } from "vitest";
import { extractMessageText, messageTimestampSeconds } from "./text.js";
describe("WhatsApp text extraction", () => {
  it("extracts a plain conversation", () => { expect(extractMessageText({ conversation: "hello" } as never)).toBe("hello"); });
  it("extracts extended text", () => { expect(extractMessageText({ extendedTextMessage: { text: "reply context" } } as never)).toBe("reply context"); });
  it("unwraps ephemeral messages", () => { expect(extractMessageText({ ephemeralMessage: { message: { conversation: "temporary" } } } as never)).toBe("temporary"); });
  it("preserves media captions while ignoring non-text media and empty messages", () => {
    expect(extractMessageText({ stickerMessage: {} } as never)).toBeNull();
    expect(extractMessageText({ imageMessage: { caption: "photo caption" } } as never)).toBe("photo caption");
    expect(extractMessageText({ videoMessage: { caption: "video caption" } } as never)).toBe("video caption");
    expect(extractMessageText(null)).toBeNull();
  });
  it("reads numeric and string message timestamps", () => {
    expect(messageTimestampSeconds({ messageTimestamp: 123, key: {} } as never)).toBe(123);
    expect(messageTimestampSeconds({ messageTimestamp: "456", key: {} } as never)).toBe(456);
  });
  it("supports protobuf Long-style timestamps", () => {
    expect(messageTimestampSeconds({ messageTimestamp: { toNumber: () => 789 }, key: {} } as never)).toBe(789);
  });
  it("rejects missing, malformed and out-of-range timestamps", () => {
    expect(messageTimestampSeconds({ key: {} } as never)).toBeNaN();
    expect(messageTimestampSeconds({ messageTimestamp: "not-a-timestamp", key: {} } as never)).toBeNaN();
    expect(messageTimestampSeconds({ messageTimestamp: 0, key: {} } as never)).toBeNaN();
    expect(messageTimestampSeconds({ messageTimestamp: 8_640_000_000_001, key: {} } as never)).toBeNaN();
    expect(messageTimestampSeconds({ messageTimestamp: { toNumber: () => Number.NaN }, key: {} } as never)).toBeNaN();
    expect(messageTimestampSeconds({ messageTimestamp: { toNumber: () => { throw new Error("invalid protobuf value"); } }, key: {} } as never)).toBeNaN();
  });
});
