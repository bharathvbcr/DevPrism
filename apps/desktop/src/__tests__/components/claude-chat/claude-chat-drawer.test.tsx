import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeChatDrawer } from "@/components/claude-chat/claude-chat-drawer";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  CLAUDE_CODE_PROVIDER_ID,
  useClaudeChatStore,
  type TabState,
} from "@/stores/claude-chat-store";
import { useDocumentStore } from "@/stores/document-store";

vi.mock("@/hooks/use-claude-events", () => ({
  useClaudeEvents: () => {},
}));

beforeAll(() => {
  Element.prototype.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

function makeTab(id: string, overrides: Partial<TabState> = {}): TabState {
  return {
    id,
    title: "Chat 1",
    projectPath: "/proj",
    sessionId: null,
    providerKey: CLAUDE_CODE_PROVIDER_ID,
    sessionProviderKey: CLAUDE_CODE_PROVIDER_ID,
    messages: [],
    isStreaming: false,
    streamingStartedAt: null,
    streamingPhase: null,
    error: null,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    draft: { input: "", pinnedContexts: [] },
    ...overrides,
  };
}

function resetStores(error: string | null = null) {
  useDocumentStore.setState({
    projectRoot: "/proj",
    files: [],
    folders: [],
    activeFileId: "",
  });
  const tab = makeTab("tab-1", { error });
  useClaudeChatStore.setState({
    tabs: [tab],
    activeTabId: tab.id,
    activeProjectPath: "/proj",
    messages: [],
    sessionId: null,
    isStreaming: false,
    streamingStartedAt: null,
    streamingPhase: null,
    error,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    pendingAttachments: [],
    pendingComposerInput: null,
    pendingPinnedContextRemovalLabels: [],
    _cancelledTabs: new Set(),
  });
}

function renderDrawer(isDocked = false) {
  return render(
    <TooltipProvider>
      <ClaudeChatDrawer isDocked={isDocked} />
    </TooltipProvider>,
  );
}

describe("ClaudeChatDrawer accessibility and focus gating", () => {
  beforeEach(() => {
    resetStores(null);
  });

  it("sets inert and aria-hidden on closed floating panel while keeping toggle button focusable", () => {
    const { container } = renderDrawer(false);

    const toggleButton = screen.getByRole("button", {
      name: "Open AI Assistant",
    });
    expect(toggleButton).toHaveAttribute("tabindex", "0");
    expect(toggleButton).toHaveAttribute("aria-hidden", "false");

    const panel = container.querySelector('aside[aria-label="AI Assistant"]');
    expect(panel).not.toBeNull();
    expect(panel).toHaveAttribute("aria-hidden", "true");
    expect(panel).toHaveAttribute("inert");
  });

  it("hides toggle button from tab order and exposes landmark when floating drawer opens", () => {
    const { container } = renderDrawer(false);

    const toggleButton = screen.getByRole("button", {
      name: "Open AI Assistant",
    });
    fireEvent.click(toggleButton);

    expect(toggleButton).toHaveAttribute("tabindex", "-1");
    expect(toggleButton).toHaveAttribute("aria-hidden", "true");

    const landmark = screen.getByRole("complementary", {
      name: "AI Assistant",
    });
    expect(landmark).toHaveAttribute("aria-hidden", "false");
    expect(landmark).not.toHaveAttribute("inert");
    expect(container.querySelector("aside")).toBe(landmark);
  });

  it("exposes separator ARIA value attributes without nested buttons and renders Collapse chat as a sibling", () => {
    renderDrawer(false);

    fireEvent.click(screen.getByRole("button", { name: "Open AI Assistant" }));

    const separator = screen.getByRole("separator", { name: "Resize chat" });
    expect(separator).toHaveAttribute("aria-orientation", "horizontal");
    expect(separator).toHaveAttribute("aria-valuemin", "260");
    expect(
      Number(separator.getAttribute("aria-valuemax")),
    ).toBeGreaterThanOrEqual(260);
    expect(
      Number(separator.getAttribute("aria-valuenow")),
    ).toBeGreaterThanOrEqual(260);
    expect(separator.querySelector("button")).toBeNull();

    const collapseBtn = screen.getByRole("button", { name: "Collapse chat" });
    expect(separator.contains(collapseBtn)).toBe(false);
    fireEvent.click(collapseBtn);

    const panel = document.querySelector('aside[aria-label="AI Assistant"]');
    expect(panel).toHaveAttribute("aria-hidden", "true");
    expect(panel).toHaveAttribute("inert");
  });

  it("renders floating error banner with role=alert", () => {
    resetStores("Connection refused");
    renderDrawer(false);

    fireEvent.click(screen.getByRole("button", { name: "Open AI Assistant" }));

    const alert = screen.getByRole("alert");
    expect(alert).toBeInTheDocument();
    expect(alert.textContent).toContain("Connection refused");
  });

  it("renders docked container as AI Assistant landmark with role=alert error banner", () => {
    resetStores("Rate limit exceeded");
    renderDrawer(true);

    const landmark = screen.getByRole("complementary", {
      name: "AI Assistant",
    });
    expect(landmark).toBeInTheDocument();

    const alert = screen.getByRole("alert");
    expect(alert).toBeInTheDocument();
    expect(alert.textContent).toContain("Rate limit exceeded");
  });
});
