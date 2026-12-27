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
  GOOGLE_GENERATIVE_AI_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(100).max(4000).default(700),
  AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000)
}).superRefine((values, ctx) => {
  const selectedKey = values.AI_PROVIDER === "google" ? values.GOOGLE_GENERATIVE_AI_API_KEY
    : values.AI_PROVIDER === "openai" ? values.OPENAI_API_KEY : values.ANTHROPIC_API_KEY;
  if (!selectedKey?.trim()) {
    ctx.addIssue({
      code: "custom",
      path: ["AI_PROVIDER"],
      message: `The API key for the selected AI provider (${values.AI_PROVIDER}) is required.`
    });
  }
});
export const env = schema.parse(process.env);
