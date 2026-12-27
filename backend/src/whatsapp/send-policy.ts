export type SendIntent = "MANUAL" | "AI_REPLY" | "AUTO_REPLY" | "SCHEDULED";
export type SendPhase = "CREATE" | "DELIVER";
export type SendPolicyInput = {
  intent: SendIntent;
  isGroup: boolean;
  canSend?: boolean;
  isMuted?: boolean;
  replyMode?: "DRAFT_ONLY" | "AUTO_REPLY" | "IGNORE";
  incomingMessage?: boolean;
  connected: boolean;
  phase?: SendPhase;
};
export type SendPolicyDecision = { allowed: true } | { allowed: false; status: 403 | 503; reason: string };

/**
 * One policy gate for every outbound path. Explicit user sends and scheduled
 * messages are allowed in muted chats; mute only suppresses automation.
 */
export function evaluateSendPolicy(input: SendPolicyInput): SendPolicyDecision {
  if (input.intent === "AI_REPLY") {
    if (input.isGroup) return { allowed: false, status: 403, reason: "AI reply suggestions cannot send to group chats." };
    if (input.incomingMessage !== true) return { allowed: false, status: 403, reason: "Only replies to incoming messages can be sent from suggestions." };
  }
  if (input.intent === "AUTO_REPLY") {
    if (input.isGroup) return { allowed: false, status: 403, reason: "Automatic replies are disabled for group chats." };
    if (input.isMuted) return { allowed: false, status: 403, reason: "Muted chats cannot trigger automatic replies." };
    if (input.replyMode !== "AUTO_REPLY") return { allowed: false, status: 403, reason: "Automatic replies are not enabled for this chat." };
    if (input.incomingMessage !== true) return { allowed: false, status: 403, reason: "Automatic replies require an incoming message." };
  }
  if (input.intent === "MANUAL" || input.intent === "SCHEDULED") {
    if (input.isGroup && input.canSend !== true) {
      return { allowed: false, status: 403, reason: "Only group admins can send messages in this group." };
    }
  }
  if (input.intent !== "SCHEDULED" || input.phase === "DELIVER") {
    if (!input.connected) return { allowed: false, status: 503, reason: "WhatsApp is not connected." };
  }
  return { allowed: true };
}
