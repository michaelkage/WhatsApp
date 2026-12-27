import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import type { LanguageModel } from "ai";
import { env } from "../config/env.js";

export type AIProvider = "google" | "openai" | "anthropic";

export function getAIModel(provider: AIProvider = env.AI_PROVIDER, model: string = env.AI_MODEL): LanguageModel {
  switch (provider) {
    case "google":
      if (!env.GOOGLE_GENERATIVE_AI_API_KEY) throw new Error("GOOGLE_GENERATIVE_AI_API_KEY is not configured");
      return createGoogleGenerativeAI({ apiKey: env.GOOGLE_GENERATIVE_AI_API_KEY })(model);
    case "openai":
      if (!env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not configured");
      return createOpenAI({ apiKey: env.OPENAI_API_KEY })(model);
    case "anthropic":
      if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not configured");
      return createAnthropic({ apiKey: env.ANTHROPIC_API_KEY })(model);
  }
}

export const aiConfig = {
  provider: env.AI_PROVIDER,
  model: env.AI_MODEL,
  fallbackProvider: env.AI_FALLBACK_PROVIDER,
  fallbackModel: env.AI_FALLBACK_MODEL,
  maxOutputTokens: env.AI_MAX_OUTPUT_TOKENS,
  timeoutMs: env.AI_TIMEOUT_MS
};
