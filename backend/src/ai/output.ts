const MAX_AI_OUTPUT_CHARACTERS = 32_000;

export function sanitizeAIOutput(value: unknown): string {
  if (typeof value !== "string") throw new Error("The AI provider returned an invalid response.");
  const text = value.replace(/\0/g, "").replace(/\r\n?/g, "\n").trim();
  if (!text) throw new Error("The AI provider returned an empty response.");
  if (text.length > MAX_AI_OUTPUT_CHARACTERS) throw new Error("The AI response exceeded the safe output limit.");
  return text;
}

export function validateAIRequest(input: { instructions: string; prompt: string; maxOutputTokens: number }): void {
  if (!input.instructions.trim() || input.instructions.length > 16_000) {
    throw new Error("AI instructions are empty or exceed the safe request limit.");
  }
  if (!input.prompt.trim() || input.prompt.length > 250_000) {
    throw new Error("AI context is empty or exceeds the safe request limit.");
  }
  if (!Number.isInteger(input.maxOutputTokens) || input.maxOutputTokens < 100 || input.maxOutputTokens > 4_000) {
    throw new Error("AI output token limit must be between 100 and 4,000.");
  }
}
