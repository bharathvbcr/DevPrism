/**
 * Bounded async concurrency pool and abort helpers for resume synthesis.
 */

/**
 * Default concurrency cap for synthesis LLM workers, matching
 * `AI_MAX_CONCURRENCY` in `@/lib/ai-assist`.
 */
export const SYNTHESIS_MAX_CONCURRENCY = 3;

/** Throws a DOMException named AbortError when the signal is aborted. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw new DOMException("Synthesis cancelled", "AbortError");
}

/** True when `err` is an AbortError thrown by cancellation or AbortSignal. */
export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { name?: string }).name === "AbortError";
}

export interface MapWithConcurrencyOptions {
  /** Maximum concurrent workers (defaults to SYNTHESIS_MAX_CONCURRENCY = 3). */
  concurrency?: number;
  /** Optional abort signal checked before starting each item. */
  signal?: AbortSignal;
}

/**
 * Run `worker` over `items` with at most `concurrency` in-flight promises,
 * returning results in the exact original index order of `items`.
 *
 * Checks `throwIfAborted(signal)` before starting and before claiming each
 * queued item, and stops claiming new items immediately if any worker rejects.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<R>,
  options: MapWithConcurrencyOptions = {},
): Promise<R[]> {
  const { signal } = options;
  throwIfAborted(signal);
  if (items.length === 0) return [];

  const requested = options.concurrency ?? SYNTHESIS_MAX_CONCURRENCY;
  const limit = Math.min(
    items.length,
    Math.max(1, Number.isFinite(requested) ? Math.floor(requested) : 1),
  );

  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let stopped = false;

  const runWorker = async (): Promise<void> => {
    while (!stopped) {
      throwIfAborted(signal);
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex = index + 1;
      try {
        results[index] = await worker(items[index]!, index);
      } catch (err) {
        stopped = true;
        throw err;
      }
    }
  };

  const workers: Promise<void>[] = [];
  for (let w = 0; w < limit; w++) {
    workers.push(runWorker());
  }

  await Promise.all(workers);
  throwIfAborted(signal);
  return results;
}
