import { invoke } from "@tauri-apps/api/core";
import {
  listen,
  type EventCallback,
  type UnlistenFn,
} from "@tauri-apps/api/event";
import { createLogger, type Logger } from "@/lib/debug/logger";
import { isTauri } from "@/lib/runtime/is-tauri";
import {
  createSetupError,
  type SetupError,
  type SetupErrorAction,
} from "@/lib/setup-error";

export type { SetupError, SetupErrorAction };

export type SetupResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: SetupError };

export interface SetupInvokeOptions {
  toolName: string;
  action: SetupErrorAction;
  logger?: Logger;
}

export interface SetupListenOptions {
  logger?: Logger;
}

const defaultSetupLogger = createLogger("setup-client");

/**
 * Guarded Tauri `invoke()` wrapper for setup, environment, provider, and skills
 * commands. Blocks IPC calls outside the desktop runtime, logs raw exceptions
 * through the structured logger, and returns a normalized `SetupResult`.
 */
export async function invokeSetup<T>(
  command: string,
  args: Record<string, unknown> | undefined,
  { toolName, action, logger = defaultSetupLogger }: SetupInvokeOptions,
): Promise<SetupResult<T>> {
  if (!isTauri()) {
    const error = createSetupError(
      new Error("Desktop IPC bridge unavailable in browser preview mode."),
      {
        toolName,
        action,
        logger,
        isDesktopRuntime: false,
        command,
      },
    );
    return { ok: false, error };
  }

  try {
    const data =
      args === undefined
        ? await invoke<T>(command)
        : await invoke<T>(command, args);
    return { ok: true, data };
  } catch (err: unknown) {
    const error = createSetupError(err, {
      toolName,
      action,
      logger,
      isDesktopRuntime: true,
      command,
    });
    return { ok: false, error };
  }
}

/**
 * Guarded Tauri `listen()` wrapper for setup and skills events. Outside the
 * desktop runtime, returns a no-op unlisten function without invoking Tauri
 * event APIs. Never throws uncaught listener registration errors.
 */
export async function listenSetup<T>(
  event: string,
  handler: EventCallback<T>,
  { logger = defaultSetupLogger }: SetupListenOptions = {},
): Promise<UnlistenFn> {
  if (!isTauri()) {
    logger.debug(`Skipped listener "${event}" outside Tauri runtime`);
    return () => {};
  }

  try {
    return await listen<T>(event, handler);
  } catch (err: unknown) {
    logger.error(`Failed to subscribe to setup event "${event}"`, {
      event,
      error: err instanceof Error ? err.message : String(err),
    });
    return () => {};
  }
}
