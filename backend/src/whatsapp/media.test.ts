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

  it("extracts image and video envelopes with bounded metadata", () => {
    const image = extractMediaDetails({ imageMessage: {
      mimetype: "image/jpeg", fileLength: 2048, jpegThumbnail: Buffer.from([1, 2])
    } } as never);
    expect(image.type).toBe("IMAGE");
    expect(image.mimeType).toBe("image/jpeg");
    expect(image.thumbnail).toBe(Buffer.from([1, 2]).toString("base64"));

    const video = extractMediaDetails({ videoMessage: {
      mimetype: "video/mp4", seconds: 17, fileName: "clip.mp4", fileLength: 4096
    } } as never);
    expect(video.type).toBe("VIDEO");
    expect(video.duration).toBe(17);
    expect(video.fileName).toBe("clip.mp4");
    expect(video.payload).toBeTruthy();
  });
  it("drops unrelated context metadata so the encrypted media envelope stays compact", () => {
    const result = extractMediaDetails({ imageMessage: {
      mimetype: "image/jpeg", mediaKey: Buffer.from([1, 2, 3]),
      url: "https://mmg.whatsapp.net/image", directPath: "/v/image",
      contextInfo: { quotedMessage: { conversation: "x".repeat(20_000) } }
    } } as never);
    expect(result.payload).toBeTruthy();
    expect(result.payload).not.toContain("quotedMessage");
  });
});
