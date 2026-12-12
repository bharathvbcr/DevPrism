import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatAppVersionLabel,
  resetAppVersionCacheForTesting,
  useAppVersion,
} from "@/hooks/use-app-version";
import { isTauri } from "@/lib/runtime/is-tauri";
import { getVersion } from "@tauri-apps/api/app";

vi.mock("@/lib/runtime/is-tauri", () => ({
  isTauri: vi.fn(() => false),
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(() => Promise.resolve("1.4.0")),
}));

describe("useAppVersion", () => {
  beforeEach(() => {
    resetAppVersionCacheForTesting();
    vi.clearAllMocks();
  });

  it("returns empty string without calling getVersion outside Tauri", () => {
    vi.mocked(isTauri).mockReturnValue(false);
    const { result } = renderHook(() => useAppVersion());

    expect(result.current).toBe("");
    expect(formatAppVersionLabel(result.current)).toBe("DevPrism");
    expect(getVersion).not.toHaveBeenCalled();
  });

  it("resolves app version in Tauri runtime", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(getVersion).mockResolvedValue("1.4.0");

    const { result } = renderHook(() => useAppVersion());

    await waitFor(() => {
      expect(result.current).toBe("1.4.0");
    });
    expect(formatAppVersionLabel(result.current)).toBe("DevPrism v1.4.0");
  });

  it("falls back cleanly when getVersion rejects", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(getVersion).mockRejectedValue(new Error("tauri unavailable"));

    const { result } = renderHook(() => useAppVersion());

    await waitFor(() => {
      expect(getVersion).toHaveBeenCalledTimes(1);
    });
    expect(result.current).toBe("");
    expect(formatAppVersionLabel(result.current)).toBe("DevPrism");
  });
});
