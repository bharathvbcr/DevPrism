import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@/lib/debug/logger";
import { formatSetupError } from "@/lib/setup-error";

function createMockLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

describe("formatSetupError", () => {
  it("returns plain-language desktop check guidance outside Tauri and logs raw error", () => {
    const logger = createMockLogger();
    const raw = new TypeError(
      "Cannot read properties of undefined (reading 'invoke')",
    );

    const result = formatSetupError(raw, {
      toolName: "Python (uv)",
      action: "check",
      logger,
      isDesktopRuntime: false,
    });

    expect(result).toBe(
      "Desktop check unavailable — click Install or retry in the desktop app.",
    );
    expect(result).not.toMatch(/TypeError|__TAURI_INTERNALS__|undefined/i);
    expect(logger.error).toHaveBeenCalledWith(
      "Python (uv) check failed",
      expect.objectContaining({
        error: "Cannot read properties of undefined (reading 'invoke')",
      }),
    );
  });

  it("normalizes raw TypeError exceptions even inside Tauri runtime", () => {
    const logger = createMockLogger();
    const raw = new TypeError("Cannot read properties of null (reading 'foo')");

    const result = formatSetupError(raw, {
      toolName: "Claude Code",
      action: "check",
      logger,
      isDesktopRuntime: true,
    });

    expect(result).toBe("Couldn't check Claude Code — click Install or retry.");
    expect(result).not.toContain("TypeError");
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("normalizes __TAURI_INTERNALS__ errors to desktop unavailable guidance", () => {
    const logger = createMockLogger();

    const result = formatSetupError(
      new Error("window.__TAURI_INTERNALS__.invoke is not a function"),
      {
        toolName: "Python (uv)",
        action: "install",
        logger,
        isDesktopRuntime: true,
      },
    );

    expect(result).toBe(
      "Desktop installer unavailable — retry in the desktop app.",
    );
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("preserves concise backend domain messages in Tauri runtime", () => {
    const logger = createMockLogger();

    const result = formatSetupError("Network unreachable while checking uv", {
      toolName: "Python (uv)",
      action: "check",
      logger,
      isDesktopRuntime: true,
    });

    expect(result).toBe("Network unreachable while checking uv");
    expect(logger.error).toHaveBeenCalledWith("Python (uv) check failed", {
      error: "Network unreachable while checking uv",
    });
  });
});
