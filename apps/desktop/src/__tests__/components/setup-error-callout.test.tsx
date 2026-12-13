import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SetupErrorCallout } from "@/components/setup-error-callout";
import type { SetupError } from "@/lib/setup-error";

describe("SetupErrorCallout", () => {
  const writeText = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
  });

  const sampleError: SetupError = {
    summary:
      "Desktop check unavailable — click Install or retry in the desktop app.",
    recommendedAction: "retry",
    technicalDetail:
      "Command: verify_groq_api_key\nTypeError: failed with gsk_1234567890secretkey",
    command: "verify_groq_api_key",
    desktopUnavailable: true,
  };

  it("keeps Technical details collapsed by default and reveals diagnostic details when expanded", () => {
    const onRetry = vi.fn();
    const onInstall = vi.fn();

    render(
      <SetupErrorCallout
        error={sampleError}
        onRetry={onRetry}
        onInstall={onInstall}
      />,
    );

    expect(screen.getByText(sampleError.summary)).toBeInTheDocument();
    expect(screen.queryByText(/Command: verify_groq_api_key/)).toBeNull();

    const toggle = screen.getByRole("button", { name: "Technical details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByText(/Command: verify_groq_api_key/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/gsk_1234567890secretkey/)).toBeNull();
    expect(screen.getByText(/\[REDACTED_API_KEY\]/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    expect(onInstall).toHaveBeenCalledTimes(1);
  });

  it("copies secret-redacted diagnostic details to clipboard", async () => {
    render(<SetupErrorCallout error={sampleError} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy details" }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const copiedText = writeText.mock.calls[0]?.[0] as string;
    expect(copiedText).toContain("Command: verify_groq_api_key");
    expect(copiedText).toContain("[REDACTED_API_KEY]");
    expect(copiedText).not.toContain("gsk_1234567890secretkey");
  });
});
