export type OutboundState = "PENDING" | "PROCESSING" | "SENT" | "UNCERTAIN";
export type OutboundDisposition = "CLAIM" | "IN_PROGRESS" | "ALREADY_SENT" | "NEEDS_REVIEW";

export function getOutboundDisposition(
  status: OutboundState,
  updatedAt: Date,
  now = new Date(),
  staleAfterMs = 5 * 60_000
): OutboundDisposition {
  if (status === "SENT") return "ALREADY_SENT";
  if (status === "UNCERTAIN") return "NEEDS_REVIEW";
  if (status === "PENDING") return "CLAIM";
  return now.getTime() - updatedAt.getTime() >= staleAfterMs ? "NEEDS_REVIEW" : "IN_PROGRESS";
}

/** A WhatsApp acknowledgement is only confirmed when Baileys returns its message key. */
export function hasConfirmedWhatsAppMessageId(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
