import { generateText } from "ai";
import { desc, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { chats, messages } from "../db/schema.js";
import { aiConfig, getAIModel } from "./provider.js";

export async function draftReply(chatJid: string, incomingText: string): Promise<string> {
  const [chat] = await db.select().from(chats).where(eq(chats.jid, chatJid)).limit(1);
  const history = await db.select().from(messages)
    .where(eq(messages.chatJid, chatJid)).orderBy(desc(messages.timestamp)).limit(18);
  const transcript = history.reverse().map((m) =>
    `${m.fromMe ? "Me" : m.senderName}: ${m.content}`
  ).join("\n");

  const result = await generateText({
    model: getAIModel(),
    system: [
      "You draft WhatsApp replies for the account owner.",
      "Write a natural, concise response matching the conversation's tone.",
      "Do not claim the user did something they have not said they did.",
      "Do not invent facts, commitments, dates, prices, or personal details.",
      "If the message needs information the owner has not supplied, ask a short clarifying question.",
      "Return only the reply text, without quotation marks or explanation.",
      chat?.customPrompt ? `Chat-specific instruction: ${chat.customPrompt}` : ""
    ].filter(Boolean).join("\n"),
    prompt: `Recent conversation:\n${transcript}\n\nNew incoming message:\n${incomingText}\n\nDraft a reply.`,
    maxOutputTokens: aiConfig.maxOutputTokens,
    abortSignal: AbortSignal.timeout(aiConfig.timeoutMs)
  });
  return result.text.trim();
}
