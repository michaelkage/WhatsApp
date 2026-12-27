export function isRetryableAIError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = "statusCode" in error && typeof error.statusCode === "number"
    ? error.statusCode
    : "status" in error && typeof error.status === "number" ? error.status : undefined;
  if (status !== undefined) return status === 408 || status === 409 || status === 429 || status >= 500;
  return /timeout|timed out|temporar|rate.?limit|overloaded|unavailable|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up/i.test(error.message);
}
