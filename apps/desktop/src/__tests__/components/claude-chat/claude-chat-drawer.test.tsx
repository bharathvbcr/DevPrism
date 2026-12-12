import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  ClaudeChatDrawer,
  DrawerResizeHandle,
} from "@/components/claude-chat/claude-chat-drawer";
import { useClaudeChatStore } from "@/stores/claude-chat-store";

vi.mock("@/hooks/use-claude-events", () => ({
  useClaudeEvents: () => {},
}));

vi.mock("@/components/claude-chat/chat-messages", () => ({
  ChatMessages: () => <div data-testid="mock-chat-messages" />,
}));

vi.mock("@/components/claude-chat/chat-composer", () => ({
  ChatComposer: ({ isOpen }: { isOpen: boolean }) => (
    <div data-testid="mock-chat-composer" data-open={String(isOpen)} />
  ),
}));

vi.mock("@/components/claude-chat/session-selector", () => ({
  SessionSelector: () => <div data-testid="mock-session-selector" />,
}));

describe("ClaudeChatDrawer accessibility and disclosure", () => {
  beforeEach(() => {
    const initialTab = useClaudeChatStore.getState().tabs[0];
    useClaudeChatStore.setState({
      tabs: [
        {
          ...initialTab,
          id: "tab-1",
          title: "Chat 1",
          isStreaming: false,
          messages: [],
        },
      ],
      activeTabId: "tab-1",
      messages: [],
      isStreaming: false,
      error: null,
      pendingAttachments: [],
    });
  });

  it("applies inert and aria-hidden on the closed floating panel and hides the toggle button from tab order when open", () => {
    const { container } = render(<ClaudeChatDrawer />);

    const aside = container.querySelector('aside[aria-label="AI Assistant"]');
    expect(aside).toBeInTheDocument();
    expect(aside).toHaveAttribute("aria-hidden", "true");
    expect(aside).toHaveAttribute("inert");

    const toggleButton = screen.getByRole("button", {
      name: "Open AI Assistant",
    });
    expect(toggleButton).toHaveAttribute("tabindex", "0");
    expect(toggleButton).toHaveAttribute("aria-hidden", "false");

    // Open the floating drawer
    fireEvent.click(toggleButton);

    expect(aside).toHaveAttribute("aria-hidden", "false");
    expect(aside).not.toHaveAttribute("inert");
    expect(toggleButton).toHaveAttribute("tabindex", "-1");
    expect(toggleButton).toHaveAttribute("aria-hidden", "true");
  });

  it("renders DrawerResizeHandle with separator ARIA range attributes and no nested buttons", () => {
    const onCollapse = vi.fn();
    const onMouseDown = vi.fn();
    const onKeyDown = vi.fn();

    render(
      <DrawerResizeHandle
        minHeight={260}
        maxHeight={800}
        currentHeight={360}
        onMouseDown={onMouseDown}
        onKeyDown={onKeyDown}
        onCollapse={onCollapse}
      />,
    );

    const separator = screen.getByRole("separator", { name: "Resize chat" });
    expect(separator).toHaveAttribute("aria-orientation", "horizontal");
    expect(separator).toHaveAttribute("aria-valuemin", "260");
    expect(separator).toHaveAttribute("aria-valuemax", "800");
    expect(separator).toHaveAttribute("aria-valuenow", "360");
    expect(separator.querySelector("button")).toBeNull();

    const collapseButton = screen.getByRole("button", {
      name: "Collapse chat",
    });
    expect(separator.contains(collapseButton)).toBe(false);

    fireEvent.click(collapseButton);
    expect(onCollapse).toHaveBeenCalledTimes(1);
  });

  it("exposes role='alert' on docked error banners inside an aside landmark", () => {
    useClaudeChatStore.setState({ error: "Connection refused" });

    render(<ClaudeChatDrawer isDocked />);

    const landmark = screen.getByRole("complementary", {
      name: "AI Assistant",
    });
    expect(landmark.tagName).toBe("ASIDE");

    const alert = screen.getByRole("alert");
    expect(alert).toBeInTheDocument();
    expect(alert.textContent).toContain("Connection refused");
  });

  it("exposes role='alert' on floating error banners when open", () => {
    useClaudeChatStore.setState({ error: "Model timeout" });

    render(<ClaudeChatDrawer />);

    fireEvent.click(screen.getByRole("button", { name: "Open AI Assistant" }));

    const alert = screen.getByRole("alert");
    expect(alert).toBeInTheDocument();
    expect(alert.textContent).toContain("Model timeout");
  });
});
