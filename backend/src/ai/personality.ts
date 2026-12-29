export const SUMMARY_TONES = ["CASUAL", "NEUTRAL", "PROFESSIONAL", "CONCISE", "PLAYFUL"] as const;
export const REPLY_TONES = ["FRIENDLY", "WARM", "PROFESSIONAL", "CONCISE", "PLAYFUL"] as const;
export type SummaryTone = typeof SUMMARY_TONES[number];
export type ReplyTone = typeof REPLY_TONES[number];

export function summaryVoice(tone: SummaryTone, enabled: boolean): string {
  if (!enabled) return "Use a neutral, straightforward and factual reporting voice. Avoid jokes, teasing, slang and emojis.";
  const voices: Record<SummaryTone, string> = {
    CASUAL: "Sound like a socially aware friend catching the owner up: conversational, lively and lightly cheeky. Open naturally when useful (for example, 'Heyyy, here's what happened'). Connect events into a readable story rather than a stiff report. Use occasional fitting emojis and gentle humour, never force them. Mention playful interpretations only when the messages clearly support them, and label uncertainty as a possibility rather than a fact.",
    NEUTRAL: "Use relaxed everyday language without teasing, slang or emojis. Be approachable, balanced and clear.",
    PROFESSIONAL: "Use polished, respectful and composed language. Focus on facts, decisions, owners and deadlines. No jokes or emojis.",
    CONCISE: "Give the shortest useful recap. Prioritise important developments, decisions and concrete follow-ups. Avoid scene-setting and filler.",
    PLAYFUL: "Use energetic banter, light humour and occasional emojis. Keep jokes affectionate and non-targeted; never ridicule, shame or sexualise participants."
  };
  return voices[tone];
}

export function replyVoice(tone: ReplyTone, enabled: boolean): string {
  if (!enabled) return "Keep the reply natural and neutral. Do not deliberately add a persona, slang, jokes or emojis.";
  const voices: Record<ReplyTone, string> = {
    FRIENDLY: "Sound friendly, relaxed and natural, like a considerate WhatsApp contact. Use light warmth and occasional emojis only when they fit the conversation.",
    WARM: "Be especially thoughtful, encouraging and kind without sounding overfamiliar or making promises on the owner's behalf.",
    PROFESSIONAL: "Be courteous, clear and polished. Avoid slang, teasing and unnecessary emojis.",
    CONCISE: "Keep it brief and direct while still sounding human. Answer the actual message without extra commentary.",
    PLAYFUL: "Use light, good-natured humour when the conversation invites it. Never force jokes, flirt on the owner's behalf, or tease someone about sensitive subjects."
  };
  return voices[tone];
}

export function resolveSummaryTone(value: string | null | undefined, fallback: SummaryTone = "CASUAL"): SummaryTone {
  return SUMMARY_TONES.includes(value as SummaryTone) ? value as SummaryTone : fallback;
}
export function resolveReplyTone(value: string | null | undefined, fallback: ReplyTone = "FRIENDLY"): ReplyTone {
  return REPLY_TONES.includes(value as ReplyTone) ? value as ReplyTone : fallback;
}
