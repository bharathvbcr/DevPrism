import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Logger } from "@/lib/debug/logger";
import { isTauri } from "@/lib/runtime/is-tauri";
import { invokeSetup, listenSetup } from "@/lib/runtime/setup-client";
import { redactSetupSecrets } from "@/lib/setup-error";

function createMockLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

describe("setup-client", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isTauri).mockReturnValue(true);
  });

  it("blocks invoke() outside Tauri and returns a structured plain-language SetupError", async () => {
    vi.mocked(isTauri).mockReturnValue(false);
    const logger = createMockLogger();

    const result = await invokeSetup("check_uv_status", undefined, {
      toolName: "Python (uv)",
      action: "check",
      logger,
    });

    expect(invoke).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.summary).toBe(
        "Desktop check unavailable — click Install or retry in the desktop app.",
      );
      expect(result.error.recommendedAction).toBe("retry");
      expect(result.error.desktopUnavailable).toBe(true);
      expect(result.error.technicalDetail).toContain(
        "Command: check_uv_status",
      );
      expect(result.error.technicalDetail).toContain(
        "Desktop IPC bridge unavailable in browser preview mode.",
      );
    }
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("blocks listen() outside Tauri and returns a safe no-op unlisten function", async () => {
    vi.mocked(isTauri).mockReturnValue(false);
    const logger = createMockLogger();
    const handler = vi.fn();

    const unlisten = await listenSetup("uv-install-complete", handler, {
      logger,
    });

    expect(listen).not.toHaveBeenCalled();
    expect(typeof unlisten).toBe("function");
    expect(() => unlisten()).not.toThrow();
    expect(logger.debug).toHaveBeenCalledTimes(1);
  });

  it("normalizes raw TypeError exceptions inside Tauri into plain-language guidance", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(invoke).mockRejectedValueOnce(
      new TypeError("Cannot read properties of undefined (reading 'invoke')"),
    );
    const logger = createMockLogger();

    const result = await invokeSetup("check_groq_cli_status", undefined, {
      toolName: "Groq",
      action: "check",
      logger,
    });

    expect(invoke).toHaveBeenCalledWith("check_groq_cli_status");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.summary).toBe(
        "Couldn't check Groq — click Install or retry.",
      );
      expect(result.error.summary).not.toMatch(/TypeError|undefined/i);
      expect(result.error.technicalDetail).toContain(
        "Cannot read properties of undefined",
      );
    }
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("catches listen() registration failures inside Tauri without throwing", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(listen).mockRejectedValueOnce(
      new Error("Listener bridge failed"),
    );
    const logger = createMockLogger();

    const unlisten = await listenSetup("skills-install-log", vi.fn(), {
      logger,
    });

    expect(typeof unlisten).toBe("function");
    expect(() => unlisten()).not.toThrow();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("redacts API keys, bearer tokens, and secret assignments in technical details", () => {
    const raw = [
      "Failed with gsk_1234567890abcdef and sk-ant-secret987654321",
      "Cursor key_abcdef1234567890 and Google AIzaSyA1234567890abcdef12345",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "api_key=my_super_secret_value token=tok_99887766",
    ].join("\n");

    const redacted = redactSetupSecrets(raw);

    expect(redacted).not.toContain("gsk_1234567890abcdef");
    expect(redacted).not.toContain("sk-ant-secret987654321");
    expect(redacted).not.toContain("key_abcdef1234567890");
    expect(redacted).not.toContain("AIzaSyA1234567890abcdef12345");
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(redacted).not.toContain("my_super_secret_value");
    expect(redacted).not.toContain("tok_99887766");
    expect(redacted).toContain("[REDACTED_API_KEY]");
    expect(redacted).toContain("[REDACTED_TOKEN]");
    expect(redacted).toContain("[REDACTED]");
  });
});
