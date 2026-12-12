import type { Logger } from "@/lib/debug/logger";
import { isTauri } from "@/lib/runtime/is-tauri";

export type SetupErrorAction = "check" | "install" | "login";

interface FormatSetupErrorOptions {
  toolName: string;
  action: SetupErrorAction;
  logger: Logger;
  isDesktopRuntime?: boolean;
}

const RAW_JS_ERROR_PATTERN =
  /__TAURI_INTERNALS__|Cannot read propert|is not a function|^(?:TypeError|ReferenceError|SyntaxError|RangeError):/i;

function extractRawError(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) {
    return {
      message: err.message || err.name,
      stack: err.stack,
    };
  }
  if (typeof err === "string") {
    return { message: err };
  }
  return { message: String(err) };
}

function isRawRuntimeException(err: unknown, rawMessage: string): boolean {
  if (
    err instanceof TypeError ||
    err instanceof ReferenceError ||
    err instanceof SyntaxError ||
    err instanceof RangeError
  ) {
    return true;
  }
  if (RAW_JS_ERROR_PATTERN.test(rawMessage)) {
    return true;
  }
  return rawMessage.includes("\n    at ");
}

/**
 * Logs raw setup exceptions to the structured debug logger and returns
 * plain-language guidance safe to display in onboarding and setup UI rows.
 */
export function formatSetupError(
  err: unknown,
  {
    toolName,
    action,
    logger,
    isDesktopRuntime = isTauri(),
  }: FormatSetupErrorOptions,
): string {
  const { message: rawMessage, stack } = extractRawError(err);
  logger.error(`${toolName} ${action} failed`, {
    error: rawMessage,
    ...(stack ? { stack } : {}),
  });

  if (!isDesktopRuntime || /__TAURI_INTERNALS__/i.test(rawMessage)) {
    if (action === "install") {
      return "Desktop installer unavailable — retry in the desktop app.";
    }
    if (action === "login") {
      return "Desktop sign-in unavailable — retry in the desktop app.";
    }
    return "Desktop check unavailable — click Install or retry in the desktop app.";
  }

  const trimmed = rawMessage.trim();
  if (!trimmed || isRawRuntimeException(err, trimmed)) {
    if (action === "install") {
      return `Couldn't install ${toolName} — check your connection and try again.`;
    }
    if (action === "login") {
      return `Couldn't start ${toolName} sign-in — try again in the desktop app.`;
    }
    return `Couldn't check ${toolName} — click Install or retry.`;
  }

  return trimmed;
}
