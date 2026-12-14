/**
 * Bounded-concurrency async mapper that preserves input order.
 * Stops starting new items on the first thrown error, waits for in-flight
 * workers to settle, and rethrows that error.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const concurrency = Math.max(
    1,
    Math.min(Math.floor(limit) || 1, items.length),
  );
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown;

  const runWorker = async () => {
    while (!hasError) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      try {
        results[idx] = await worker(items[idx]!, idx);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  if (hasError) throw firstError;
  return results;
}
