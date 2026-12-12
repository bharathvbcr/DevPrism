/**
 * Bounded concurrency pool for independent async pipeline tasks.
 * Preserves input index order, respects `AbortSignal`, and stops launching
 * queued workers once aborted or when a worker throws.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (items.length === 0) return [];
  if (signal?.aborted) {
    throw new DOMException("Synthesis cancelled", "AbortError");
  }

  const maxWorkers = Math.max(1, Math.min(limit, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown = null;

  const runWorker = async () => {
    while (!hasError) {
      if (signal?.aborted) {
        if (!hasError) {
          hasError = true;
          firstError = new DOMException("Synthesis cancelled", "AbortError");
        }
        return;
      }
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index]!, index);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: maxWorkers }, () => runWorker()));
  if (hasError) throw firstError;
  if (signal?.aborted) {
    throw new DOMException("Synthesis cancelled", "AbortError");
  }
  return results;
}
