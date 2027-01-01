export type MessageReaction = { messageId: string; reactorJid: string; reactorName: string; emoji: string; timestamp: string };
export type ChatMessage = {
  id: string; senderJid?: string; senderName: string; content: string; fromMe: boolean;
  quotedMessageId?: string | null; quotedSenderName?: string | null; quotedContent?: string | null;
  quotedFromMe?: boolean | null; reactions?: MessageReaction[]; readAt?: string | null;
  receiptStatus?: "RECEIVED" | "SENT" | "SERVER_ACK" | "DELIVERED" | "READ" | "PLAYED";
  timestamp: string; mediaType?: string | null; mediaMimeType?: string | null;
  mediaThumbnail?: string | null; mediaDuration?: number | null; mediaFileName?: string | null;
  transcriptionStatus?: string; transcriptionText?: string | null;
};
