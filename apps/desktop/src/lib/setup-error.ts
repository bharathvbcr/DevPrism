import type { Logger } from "@/lib/debug/logger";
import { isTauri } from "@/lib/runtime/is-tauri";

export type SetupErrorAction =
  | "check"
  | "install"
  | "login"
  | "verify"
  | "load"
  | "manage";

export type SetupRecoveryAction = "retry" | "install" | "login";

export interface SetupError {
  summary: string;
  recommendedAction: SetupRecoveryAction;
  technicalDetail: string;
  command?: string;
  desktopUnavailable?: boolean;
}

export interface FormatSetupErrorOptions {
  toolName: string;
  action: SetupErrorAction;
  logger: Logger;
  isDesktopRuntime?: boolean;
  command?: string;
}

const RAW_JS_ERROR_PATTERN =
  /__TAURI_INTERNALS__|Cannot read propert|is not a function|^(?:TypeError|ReferenceError|SyntaxError|RangeError):/i;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\bgsk_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_API_KEY]"],
  [/\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_API_KEY]"],
  [/\bkey_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_API_KEY]"],
  [/\bAIza[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_API_KEY]"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED_TOKEN]"],
  [
    /(["']?(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|token|secret|password|authorization)["']?\s*[:=]\s*["']?)([^\s"',;}\]]+)/gi,
    "$1[REDACTED]",
  ],
];

/**
 * Strips API keys, bearer tokens, and secret key-value assignments from
 * diagnostic strings before displaying or writing to the clipboard.
 */
export function redactSetupSecrets(text: string): string {
  let redacted = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, replacement);
  }
  return redacted;
}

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

function resolveSummary(
  err: unknown,
  rawMessage: string,
  toolName: string,
  action: SetupErrorAction,
  isDesktopRuntime: boolean,
): { summary: string; desktopUnavailable: boolean } {
  if (!isDesktopRuntime || /__TAURI_INTERNALS__/i.test(rawMessage)) {
    if (action === "install") {
      return {
        summary: "Desktop installer unavailable — retry in the desktop app.",
        desktopUnavailable: true,
      };
    }
    if (action === "login") {
      return {
        summary: "Desktop sign-in unavailable — retry in the desktop app.",
        desktopUnavailable: true,
      };
    }
    if (action === "verify") {
      return {
        summary:
          "Desktop credential verification unavailable — retry in the desktop app.",
        desktopUnavailable: true,
      };
    }
    if (action === "load") {
      return {
        summary: `Unable to load ${toolName} in browser preview — open the desktop app to continue.`,
        desktopUnavailable: true,
      };
    }
    if (action === "manage") {
      return {
        summary: `${toolName} management requires the desktop app — retry in the desktop app.`,
        desktopUnavailable: true,
      };
    }
    return {
      summary:
        "Desktop check unavailable — click Install or retry in the desktop app.",
      desktopUnavailable: true,
    };
  }

  const trimmed = rawMessage.trim();
  if (!trimmed || isRawRuntimeException(err, trimmed)) {
    if (action === "install") {
      return {
        summary: `Couldn't install ${toolName} — check your connection and try again.`,
        desktopUnavailable: false,
      };
    }
    if (action === "login") {
      return {
        summary: `Couldn't start ${toolName} sign-in — try again in the desktop app.`,
        desktopUnavailable: false,
      };
    }
    if (action === "verify") {
      return {
        summary: `Couldn't verify ${toolName} credentials — check your key and try again.`,
        desktopUnavailable: false,
      };
    }
    if (action === "load") {
      return {
        summary: `Couldn't load ${toolName} — try again.`,
        desktopUnavailable: false,
      };
    }
    if (action === "manage") {
      return {
        summary: `Couldn't complete the ${toolName} action — try again.`,
        desktopUnavailable: false,
      };
    }
    return {
      summary: `Couldn't check ${toolName} — click Install or retry.`,
      desktopUnavailable: false,
    };
  }

  return {
    summary: redactSetupSecrets(trimmed),
    desktopUnavailable: false,
  };
}

function inferRecommendedAction(action: SetupErrorAction): SetupRecoveryAction {
  if (action === "install") return "install";
  if (action === "login") return "login";
  return "retry";
}

function buildTechnicalDetail(
  rawMessage: string,
  stack: string | undefined,
  command?: string,
): string {
  const parts: string[] = [];
  if (command) {
    parts.push(`Command: ${command}`);
  }
  if (stack && stack.trim().length > 0) {
    parts.push(stack.trim());
  } else if (rawMessage.trim().length > 0) {
    parts.push(rawMessage.trim());
  } else {
    parts.push("Unknown setup error");
  }
  return redactSetupSecrets(parts.join("\n"));
}

/**
 * Logs raw setup exceptions to the structured debug logger and returns
 * a structured SetupError with plain-language summary, recommended action,
 * and redacted technical diagnostic details.
 */
export function createSetupError(
  err: unknown,
  {
    toolName,
    action,
    logger,
    isDesktopRuntime = isTauri(),
    command,
  }: FormatSetupErrorOptions,
): SetupError {
  const { message: rawMessage, stack } = extractRawError(err);
  const redactedMessage = redactSetupSecrets(rawMessage);
  const redactedStack = stack ? redactSetupSecrets(stack) : undefined;

  logger.error(`${toolName} ${action} failed`, {
    ...(command ? { command } : {}),
    error: redactedMessage,
    ...(redactedStack ? { stack: redactedStack } : {}),
  });

  const { summary, desktopUnavailable } = resolveSummary(
    err,
    rawMessage,
    toolName,
    action,
    isDesktopRuntime,
  );

  return {
    summary,
    recommendedAction: inferRecommendedAction(action),
    technicalDetail: buildTechnicalDetail(rawMessage, stack, command),
    ...(command ? { command } : {}),
    desktopUnavailable,
  };
}

/**
 * Logs raw setup exceptions to the structured debug logger and returns
 * plain-language guidance safe to display in onboarding and setup UI rows.
 */
export function formatSetupError(
  err: unknown,
  options: FormatSetupErrorOptions,
): string {
  return createSetupError(err, options).summary;
}
