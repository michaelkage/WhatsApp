import { generateText } from "ai";
import { withAIConcurrency } from "./limit.js";
import { aiConfig, getAIModel } from "./provider.js";

const MAX_PRIMARY_ATTEMPTS = 2;
const RETRY_BASE_MS = 250;

export function isRetryableAIError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = "statusCode" in error && typeof error.statusCode === "number"
    ? error.statusCode
    : "status" in error && typeof error.status === "number" ? error.status : undefined;
  if (status !== undefined) return status === 408 || status === 409 || status === 429 || status >= 500;
  return /timeout|timed out|temporar|rate.?limit|overloaded|unavailable|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up/i.test(error.message);
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("AI request cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function requestSignal(external?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(aiConfig.timeoutMs);
  return external ? AbortSignal.any([external, timeout]) : timeout;
}

export interface AITextRequest {
  instructions: string;
  prompt: string;
  maxOutputTokens: number;
  signal?: AbortSignal;
}

/**
 * Central AI execution boundary: bounded concurrency, per-attempt deadlines,
 * one retry for transient provider failures, and an explicitly configured
 * fallback provider. No fallback model or provider is guessed.
 */
export async function generateAIText(request: AITextRequest) {
  return withAIConcurrency(async () => {
    let primaryError: unknown;
    for (let attempt = 0; attempt < MAX_PRIMARY_ATTEMPTS; attempt++) {
      request.signal?.throwIfAborted();
      try {
        const result = await generateText({
          model: getAIModel(),
          instructions: request.instructions,
          prompt: request.prompt,
          maxOutputTokens: request.maxOutputTokens,
          abortSignal: requestSignal(request.signal)
        });
        return { ...result, provider: aiConfig.provider, model: aiConfig.model };
      } catch (error) {
        request.signal?.throwIfAborted();
        primaryError = error;
        if (!isRetryableAIError(error) || attempt === MAX_PRIMARY_ATTEMPTS - 1) break;
        await wait(RETRY_BASE_MS * (attempt + 1), request.signal);
      }
    }

    if (aiConfig.fallbackProvider && aiConfig.fallbackModel && isRetryableAIError(primaryError)) {
      request.signal?.throwIfAborted();
      const result = await generateText({
        model: getAIModel(aiConfig.fallbackProvider, aiConfig.fallbackModel),
        instructions: request.instructions,
        prompt: request.prompt,
        maxOutputTokens: request.maxOutputTokens,
        abortSignal: requestSignal(request.signal)
      });
      return { ...result, provider: aiConfig.fallbackProvider, model: aiConfig.fallbackModel };
    }

    throw primaryError instanceof Error ? primaryError : new Error("AI generation failed");
  });
}
