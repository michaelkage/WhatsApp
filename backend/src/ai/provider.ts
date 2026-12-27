import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import type { LanguageModel } from "ai";
import { env } from "../config/env.js";

export function getAIModel(): LanguageModel {
  switch (env.AI_PROVIDER) {
    case "google":
      if (!env.GOOGLE_GENERATIVE_AI_API_KEY) throw new Error("GOOGLE_GENERATIVE_AI_API_KEY is not configured");
      return createGoogleGenerativeAI({ apiKey: env.GOOGLE_GENERATIVE_AI_API_KEY })(env.AI_MODEL);
    case "openai":
      if (!env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not configured");
      return createOpenAI({ apiKey: env.OPENAI_API_KEY })(env.AI_MODEL);
    case "anthropic":
      if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not configured");
      return createAnthropic({ apiKey: env.ANTHROPIC_API_KEY })(env.AI_MODEL);
  }
}

export const aiConfig = {
  provider: env.AI_PROVIDER,
  model: env.AI_MODEL,
  maxOutputTokens: env.AI_MAX_OUTPUT_TOKENS,
  timeoutMs: env.AI_TIMEOUT_MS
};
