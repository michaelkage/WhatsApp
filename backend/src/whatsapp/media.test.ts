import { describe, expect, it } from "vitest";
import { BufferJSON } from "@whiskeysockets/baileys";
import { extractMediaDetails } from "./media.js";

describe("extractMediaDetails", () => {
  it("extracts a sticker wrapped in view-once V2 content", () => {
    const mediaKey = Buffer.from([1, 2, 3, 4]);
    const result = extractMediaDetails({
      viewOnceMessageV2: { message: { stickerMessage: {
        mimetype: "image/webp", mediaKey, url: "https://mmg.whatsapp.net/sticker",
        directPath: "/v/t62.15575-24/sticker", fileLength: 321, isAnimated: true,
        jpegThumbnail: Buffer.from([9, 8, 7])
      } } }
    } as never);
    expect(result.type).toBe("STICKER");
    expect(result.mimeType).toBe("image/webp");
    expect(result.thumbnail).toBe(Buffer.from([9, 8, 7]).toString("base64"));
    expect(result.payload).toBeTruthy();
    const stored = JSON.parse(result.payload!, BufferJSON.reviver) as { type: string; content: { mediaKey: Buffer; jpegThumbnail?: Buffer } };
    expect(stored.type).toBe("STICKER");
    expect(stored.content.mediaKey).toEqual(mediaKey);
    expect(stored.content.jpegThumbnail).toBeUndefined();
  });

  it("unwraps document-caption and ephemeral envelopes", () => {
    const result = extractMediaDetails({
      ephemeralMessage: { message: { documentWithCaptionMessage: { message: {
        documentMessage: { mimetype: "application/pdf", fileName: "notes.pdf", fileLength: 99 }
      } } } }
    } as never);
    expect(result.type).toBe("DOCUMENT");
    expect(result.fileName).toBe("notes.pdf");
  });

  it("keeps voice notes distinct from ordinary audio", () => {
    expect(extractMediaDetails({ audioMessage: { mimetype: "audio/ogg", ptt: true, seconds: 8 } } as never).type).toBe("VOICE_NOTE");
    expect(extractMediaDetails({ audioMessage: { mimetype: "audio/mpeg", ptt: false } } as never).type).toBe("AUDIO");
  });
});
