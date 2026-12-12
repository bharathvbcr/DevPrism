import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { act, render, screen } from "@testing-library/react";
import {
  ChatMessages,
  useChatLiveAnnouncer,
} from "@/components/claude-chat/chat-messages";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useClaudeChatStore } from "@/stores/claude-chat-store";

beforeAll(() => {
  Element.prototype.scrollTo = () => {};
});

function LiveAnnouncerHarness({
  isStreaming,
  phase,
}: {
  isStreaming: boolean;
  phase: string | null;
}) {
  const { liveRegion } = useChatLiveAnnouncer(isStreaming, phase);
  return <div>{liveRegion}</div>;
}

describe("ChatMessages live region and log semantics", () => {
  beforeEach(() => {
    const tabId = useClaudeChatStore.getState().tabs[0]?.id ?? "t1";
    useClaudeChatStore.setState({
      messages: [],
      activeTabId: tabId,
      isStreaming: false,
      streamingStartedAt: null,
      streamingPhase: null,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("exposes role='log' and aria-live='polite' on the scrollable message viewport", () => {
    render(
      <TooltipProvider>
        <ChatMessages />
      </TooltipProvider>,
    );

    const log = screen.getByRole("log", { name: "Conversation messages" });
    expect(log).toBeInTheDocument();
    expect(log).toHaveAttribute("aria-live", "polite");
    expect(log).toHaveAttribute("aria-relevant", "additions");
  });

  it("announces streaming phase changes in an sr-only status region and ignores per-second timer ticks", () => {
    vi.useFakeTimers();
    const startTime = Date.now();
    const tabId = useClaudeChatStore.getState().tabs[0]?.id ?? "t1";

    useClaudeChatStore.setState({
      messages: [],
      activeTabId: tabId,
      isStreaming: true,
      streamingStartedAt: startTime,
      streamingPhase: "thinking",
    });

    const { container } = render(
      <TooltipProvider>
        <ChatMessages />
      </TooltipProvider>,
    );

    const status = container.querySelector(
      '[role="status"][aria-live="polite"][aria-atomic="true"].sr-only',
    );
    expect(status).toBeInTheDocument();
    expect(status?.textContent).toBe("Thinking…");

    // Advance 5 seconds so the visual elapsed timer ticks to "5s"
    act(() => {
      vi.advanceTimersByTime(5000);
    });

    // Live region must still announce only the phase label, with no elapsed seconds
    expect(status?.textContent).toBe("Thinking…");
    expect(status?.textContent).not.toContain("5s");

    // Visual elapsed timer and dots are marked aria-hidden="true"
    const elapsedEl = screen.getByText("5s");
    expect(elapsedEl).toHaveAttribute("aria-hidden", "true");

    // Transitioning phase updates the live region once
    act(() => {
      useClaudeChatStore.setState({ streamingPhase: "tool" });
    });
    expect(status?.textContent).toBe("Running tool…");

    // Stopping streaming clears the announcement
    act(() => {
      useClaudeChatStore.setState({
        isStreaming: false,
        streamingPhase: null,
      });
    });
    expect(status?.textContent).toBe("");
  });

  it("useChatLiveAnnouncer updates sr-only status text only when streamingPhase transitions", () => {
    const { rerender } = render(
      <LiveAnnouncerHarness isStreaming={false} phase={null} />,
    );

    const status = screen.getByRole("status");
    expect(status).toHaveClass("sr-only");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveAttribute("aria-atomic", "true");
    expect(status.textContent).toBe("");

    rerender(<LiveAnnouncerHarness isStreaming={true} phase="prep" />);
    expect(status.textContent).toBe("Preparing…");

    rerender(<LiveAnnouncerHarness isStreaming={true} phase="chat" />);
    expect(status.textContent).toBe("Writing…");

    rerender(<LiveAnnouncerHarness isStreaming={false} phase="chat" />);
    expect(status.textContent).toBe("");
  });
});
