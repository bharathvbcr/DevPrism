/** Maximum retained raw log size in memory per compile root (1 MiB). */
export const MAX_RAW_LOG_BYTES = 1024 * 1024;

export type LogLineSeverity = "error" | "warning" | "bad_box" | "info";

const textEncoder = new TextEncoder();

/** Return UTF-8 byte length of a string. */
export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

/**
 * Truncate a log string from the front so its UTF-8 byte length never exceeds
 * `maxBytes`, preferring a newline boundary so lines stay intact.
 */
export function truncateLogTail(
  rawLog: string,
  maxBytes: number = MAX_RAW_LOG_BYTES,
): string {
  if (!rawLog || maxBytes <= 0) return "";
  if (utf8ByteLength(rawLog) <= maxBytes) return rawLog;

  // Binary search the smallest character start index whose suffix fits in maxBytes.
  let lo = 0;
  let hi = rawLog.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (utf8ByteLength(rawLog.slice(mid)) > maxBytes) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  let start = lo;
  // Avoid splitting a UTF-16 surrogate pair.
  if (start > 0 && start < rawLog.length) {
    const code = rawLog.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) {
      start += 1;
    }
  }

  // Prefer advancing to the next newline boundary so the first retained line is whole.
  const nextNewline = rawLog.indexOf("\n", start);
  if (nextNewline !== -1 && nextNewline + 1 < rawLog.length) {
    start = nextNewline + 1;
  }

  return rawLog.slice(start);
}

/**
 * Append `chunk` to `existing` using ring-buffer tail retention capped at
 * `maxBytes` (default 1 MiB).
 */
export function appendBoundedLog(
  existing: string,
  chunk: string,
  maxBytes: number = MAX_RAW_LOG_BYTES,
): string {
  if (!chunk) return truncateLogTail(existing, maxBytes);
  if (!existing) return truncateLogTail(chunk, maxBytes);
  return truncateLogTail(existing + chunk, maxBytes);
}

/** Classify a single raw TeX log line for color coding and filtering. */
export function classifyLogLine(line: string): LogLineSeverity {
  const trimmed = line.trim();
  if (!trimmed) return "info";

  if (
    trimmed.startsWith("!") ||
    /^l\.\d+\b/.test(trimmed) ||
    trimmed.includes("LaTeX Error:") ||
    (trimmed.includes("Package ") && trimmed.includes(" Error:")) ||
    (trimmed.includes("Class ") && trimmed.includes(" Error:")) ||
    trimmed.startsWith("Fatal error") ||
    trimmed.startsWith("Emergency stop")
  ) {
    return "error";
  }

  if (
    trimmed.startsWith("Overfull \\hbox") ||
    trimmed.startsWith("Underfull \\hbox") ||
    trimmed.startsWith("Overfull \\vbox") ||
    trimmed.startsWith("Underfull \\vbox")
  ) {
    return "bad_box";
  }

  if (
    trimmed.startsWith("LaTeX Warning:") ||
    trimmed.startsWith("LaTeX Font Warning:") ||
    (trimmed.startsWith("Package ") && trimmed.includes(" Warning:")) ||
    (trimmed.startsWith("Class ") && trimmed.includes(" Warning:")) ||
    trimmed.startsWith("Hyperref Warning:") ||
    trimmed.startsWith("warning:")
  ) {
    return "warning";
  }

  return "info";
}
