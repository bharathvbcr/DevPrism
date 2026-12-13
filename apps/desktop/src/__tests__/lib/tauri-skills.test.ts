import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkSkillsInstalled,
  isSkillCommandError,
  listInstalledSkills,
  parseSkillCommandError,
  type SkillCommandError,
} from "@/lib/tauri/skills";

describe("tauri/skills error parsing and wrappers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("preserves structured SkillCommandError payloads", () => {
    const payload: SkillCommandError = {
      code: "MISSING_SKILL_MD",
      user_message: "Choose a folder containing SKILL.md.",
      technical_detail: "No SKILL.md found under /tmp/empty",
      retryable: false,
    };

    expect(isSkillCommandError(payload)).toBe(true);
    expect(parseSkillCommandError(payload)).toEqual(payload);
  });

  it("parses JSON-encoded SkillCommandError strings", () => {
    const raw = JSON.stringify({
      code: "PERMISSION_DENIED",
      user_message: "Permission denied.",
      technical_detail: "EACCES /Users/test/.claude/skills",
      retryable: true,
    });

    const parsed = parseSkillCommandError(raw);
    expect(parsed.code).toBe("PERMISSION_DENIED");
    expect(parsed.user_message).toBe("Permission denied.");
    expect(parsed.technical_detail).toBe("EACCES /Users/test/.claude/skills");
    expect(parsed.retryable).toBe(true);
  });

  it("preserves plain Tauri runtime strings gracefully", () => {
    const parsed = parseSkillCommandError("Network unreachable");
    expect(parsed).toEqual({
      code: "UNKNOWN_ERROR",
      user_message: "Network unreachable",
      technical_detail: null,
      retryable: true,
    });
  });

  it("sanitizes raw JS/Tauri runtime exceptions and never produces [object Object]", () => {
    const runtimeErr = parseSkillCommandError(
      new TypeError("Cannot read properties of undefined (reading 'invoke')"),
      "Fallback message",
    );
    expect(runtimeErr.user_message).toBe("Fallback message");
    expect(runtimeErr.technical_detail).toContain("Cannot read properties");
    expect(runtimeErr.retryable).toBe(true);

    const opaqueObj = parseSkillCommandError(
      { unexpected: true },
      "Safe fallback",
    );
    expect(opaqueObj.user_message).toBe("Safe fallback");
    expect(opaqueObj.user_message).not.toContain("[object Object]");
  });

  it("normalizes rejected invoke errors in checkSkillsInstalled and listInstalledSkills", async () => {
    const backendError: SkillCommandError = {
      code: "PERMISSION_DENIED",
      user_message: "Could not inspect the skills directory.",
      technical_detail: "Failed to read skills dir: permission denied",
      retryable: true,
    };
    vi.mocked(invoke).mockRejectedValueOnce(backendError);

    await expect(checkSkillsInstalled(null)).rejects.toEqual(backendError);

    vi.mocked(invoke).mockRejectedValueOnce({ weird: "object" });
    await expect(listInstalledSkills(null)).rejects.toMatchObject({
      code: "UNKNOWN_ERROR",
      user_message: "Couldn't list installed skills. Please try again.",
      retryable: true,
    });
  });
});
