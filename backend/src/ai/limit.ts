const MAX_CONCURRENT_AI_CALLS = 2;
const MAX_WAITING_AI_CALLS = 30;
let active = 0;
const waiting: Array<() => void> = [];

/** A tiny FIFO semaphore to cap model requests and keep the free-tier process predictable. */
export async function withAIConcurrency<T>(task: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENT_AI_CALLS) {
    if (waiting.length >= MAX_WAITING_AI_CALLS) throw new Error("AI request queue is full; try again shortly.");
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    active++;
  }
  try {
    return await task();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}
