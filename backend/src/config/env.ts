import "dotenv/config";
import { z } from "zod";
const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default("0.0.0.0"),
  DATABASE_URL: z.string().url(),
  APP_API_KEY: z.string().min(24),
  CRON_SECRET: z.string().min(24),
  FRONTEND_ORIGIN: z.string().default("http://localhost:5173"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("warn"),
  WHATSAPP_ENABLED: z.enum(["true", "false"]).default("true").transform((value) => value === "true"),
  AI_PROVIDER: z.enum(["google", "openai", "anthropic"]).default("google"),
  AI_MODEL: z.string().default("gemini-3.5-flash-lite"),
  AI_FALLBACK_PROVIDER: z.preprocess((value) => value === "" ? undefined : value, z.enum(["google", "openai", "anthropic"]).optional()),
  AI_FALLBACK_MODEL: z.string().optional(),
  GOOGLE_GENERATIVE_AI_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(100).max(4000).default(700),
  AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000)
}).superRefine((values, ctx) => {
  const keyFor = (provider: "google" | "openai" | "anthropic") =>
    provider === "google" ? values.GOOGLE_GENERATIVE_AI_API_KEY
      : provider === "openai" ? values.OPENAI_API_KEY : values.ANTHROPIC_API_KEY;
  if (!keyFor(values.AI_PROVIDER)?.trim()) {
    ctx.addIssue({
      code: "custom",
      path: ["AI_PROVIDER"],
      message: `The API key for the selected AI provider (${values.AI_PROVIDER}) is required.`
    });
  }
  if (values.AI_FALLBACK_PROVIDER) {
    if (values.AI_FALLBACK_PROVIDER === values.AI_PROVIDER) {
      ctx.addIssue({ code: "custom", path: ["AI_FALLBACK_PROVIDER"], message: "Fallback provider must differ from the primary provider." });
    }
    if (!values.AI_FALLBACK_MODEL?.trim()) {
      ctx.addIssue({ code: "custom", path: ["AI_FALLBACK_MODEL"], message: "AI_FALLBACK_MODEL is required when a fallback provider is configured." });
    }
    if (!keyFor(values.AI_FALLBACK_PROVIDER)?.trim()) {
      ctx.addIssue({ code: "custom", path: ["AI_FALLBACK_PROVIDER"], message: `The API key for fallback provider (${values.AI_FALLBACK_PROVIDER}) is required.` });
    }
  } else if (values.AI_FALLBACK_MODEL) {
    ctx.addIssue({ code: "custom", path: ["AI_FALLBACK_MODEL"], message: "Configure AI_FALLBACK_PROVIDER when setting AI_FALLBACK_MODEL." });
  }
});
export const env = schema.parse(process.env);
