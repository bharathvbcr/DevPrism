import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserPreviewBanner } from "@/components/browser-preview-banner";
import { isTauri } from "@/lib/runtime/is-tauri";

vi.mock("@/lib/runtime/is-tauri", () => ({
  isTauri: vi.fn(() => false),
}));

describe("BrowserPreviewBanner", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.mocked(isTauri).mockReturnValue(false);
  });

  it("renders a single close icon button and hides immediately on click", async () => {
    const user = userEvent.setup();
    render(<BrowserPreviewBanner />);

    expect(screen.getByText("Browser preview mode")).toBeInTheDocument();
    const dismissButtons = screen.getAllByRole("button", { name: "Dismiss" });
    expect(dismissButtons).toHaveLength(1);

    await user.click(dismissButtons[0]);

    expect(screen.queryByText("Browser preview mode")).not.toBeInTheDocument();
    expect(
      sessionStorage.getItem("devprism-browser-preview-banner-dismissed"),
    ).toBe("1");
  });

  it("stays hidden across remounts in the same session", () => {
    sessionStorage.setItem("devprism-browser-preview-banner-dismissed", "1");
    render(<BrowserPreviewBanner />);

    expect(screen.queryByText("Browser preview mode")).not.toBeInTheDocument();
  });

  it("does not render in Tauri desktop runtime", () => {
    vi.mocked(isTauri).mockReturnValue(true);
    render(<BrowserPreviewBanner />);

    expect(screen.queryByText("Browser preview mode")).not.toBeInTheDocument();
  });
});
