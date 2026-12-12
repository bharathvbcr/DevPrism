import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const aiCompleteMock = vi.fn<() => Promise<string>>();
const canUseAiAssistMock = vi.fn<() => boolean>();

vi.mock("@/lib/ai-assist", () => ({
  aiComplete: (...args: unknown[]) => aiCompleteMock(...(args as [])),
  canUseAiAssist: () => canUseAiAssistMock(),
}));

import {
  CommandPalette,
  OPEN_SIDEBAR_SECTION_EVENT,
} from "@/components/command-palette";
import { CHAT_DRAWER_OPEN_EVENT } from "@/lib/chat-drawer-events";
import { useCareerStore } from "@/stores/career-store";
import { useDocumentStore } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useSpacesStore } from "@/stores/spaces-store";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function openPaletteWithShortcut(key: "k" | "K" = "k", useCtrl = false) {
  fireEvent.keyDown(window, {
    key,
    metaKey: !useCtrl,
    ctrlKey: useCtrl,
  });
}

describe("CommandPalette", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canUseAiAssistMock.mockReturnValue(false);
    useSettingsStore.setState({
      aiCommandPalette: true,
      autoCompile: false,
      vimMode: false,
      pdfDarkMode: false,
      spellCheck: false,
      aiAssistEnabled: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps backdrop out of tab order, traps Tab, and dismisses on Escape without bubbling to window", () => {
    const windowEscapeListener = vi.fn();
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        windowEscapeListener(e);
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);

    try {
      render(
        <div>
          <button type="button" data-testid="opener">
            Workspace opener
          </button>
          <CommandPalette />
        </div>,
      );

      const opener = screen.getByTestId("opener");
      opener.focus();
      expect(document.activeElement).toBe(opener);

      openPaletteWithShortcut();

      const dialog = screen.getByRole("dialog", { name: "Command palette" });
      const input = screen.getByPlaceholderText(
        "Type a command or ask about this project…",
      );
      expect(document.activeElement).toBe(input);

      const backdrop = dialog.querySelector(
        'button[aria-label="Close command palette"]',
      );
      expect(backdrop).not.toBeNull();
      expect(backdrop).toHaveAttribute("tabindex", "-1");
      expect(backdrop).toHaveAttribute("aria-hidden", "true");

      // Pressing Tab stays trapped on the input and never moves focus to backdrop.
      fireEvent.keyDown(input, { key: "Tab" });
      expect(document.activeElement).toBe(input);

      fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(input);

      // Even if focus somehow lands on the backdrop outside <Command>, Escape
      // handled on the dialog container dismisses the palette and stops propagation.
      (backdrop as HTMLButtonElement).focus();
      fireEvent.keyDown(backdrop as HTMLButtonElement, { key: "Escape" });

      expect(
        screen.queryByRole("dialog", { name: "Command palette" }),
      ).not.toBeInTheDocument();
      expect(document.activeElement).toBe(opener);
      expect(windowEscapeListener).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", onWindowKeyDown);
    }
  });

  it("routes Cmd/Ctrl+K close through close(), restoring focus and invalidating in-flight AI routing", async () => {
    vi.useFakeTimers();
    canUseAiAssistMock.mockReturnValue(true);
    const deferred = createDeferred<string>();
    aiCompleteMock.mockReturnValueOnce(deferred.promise);

    render(
      <div>
        <button type="button" data-testid="opener">
          Workspace opener
        </button>
        <CommandPalette />
      </div>,
    );

    const opener = screen.getByTestId("opener");
    opener.focus();

    openPaletteWithShortcut("k", true);
    const input = screen.getByPlaceholderText(
      "Type a command or ask about this project…",
    );
    fireEvent.change(input, { target: { value: "make it dark night" } });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    expect(aiCompleteMock).toHaveBeenCalledTimes(1);

    // Close via Ctrl+K while aiComplete is still in-flight.
    openPaletteWithShortcut("k", true);
    expect(
      screen.queryByRole("dialog", { name: "Command palette" }),
    ).not.toBeInTheDocument();
    expect(document.activeElement).toBe(opener);

    // Resolving the stale request after close must not surface a suggestion.
    await act(async () => {
      deferred.resolve(JSON.stringify({ id: "toggle-pdf-dark-mode" }));
      await Promise.resolve();
    });

    openPaletteWithShortcut("k", true);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("");
    expect(
      screen.queryByText(/AI suggestion: Toggle PDF dark mode/),
    ).not.toBeInTheDocument();
  });

  it("restores focus to the connected opener before open-chat dispatches so ClaudeChatDrawer captures it", () => {
    let activeElementDuringOpenChat: Element | null = null;
    const onOpenChat = vi.fn(() => {
      activeElementDuringOpenChat = document.activeElement;
    });
    window.addEventListener(CHAT_DRAWER_OPEN_EVENT, onOpenChat);

    try {
      render(
        <div>
          <button type="button" data-testid="opener">
            Editor focus target
          </button>
          <CommandPalette />
        </div>,
      );

      const opener = screen.getByTestId("opener");
      opener.focus();

      openPaletteWithShortcut();
      const openChatItem = screen.getByText("Open chat and focus input");
      fireEvent.click(openChatItem);

      expect(onOpenChat).toHaveBeenCalledTimes(1);
      expect(activeElementDuringOpenChat).toBe(opener);
      expect(
        screen.queryByRole("dialog", { name: "Command palette" }),
      ).not.toBeInTheDocument();
    } finally {
      window.removeEventListener(CHAT_DRAWER_OPEN_EVENT, onOpenChat);
    }
  });

  it("blurs the palette input instead of leaving focus on an unmounting node when the opener disconnects", () => {
    let activeElementDuringOpenChat: Element | null = null;
    const onOpenChat = vi.fn(() => {
      activeElementDuringOpenChat = document.activeElement;
    });
    window.addEventListener(CHAT_DRAWER_OPEN_EVENT, onOpenChat);

    try {
      const { rerender } = render(
        <div>
          <button type="button" data-testid="opener">
            Temporary opener
          </button>
          <CommandPalette />
        </div>,
      );

      const opener = screen.getByTestId("opener");
      opener.focus();
      openPaletteWithShortcut();

      // Remove the opener from the DOM while keeping CommandPalette mounted.
      rerender(
        <div>
          {null}
          <CommandPalette />
        </div>,
      );
      expect(opener.isConnected).toBe(false);

      fireEvent.click(screen.getByText("Open chat and focus input"));

      expect(onOpenChat).toHaveBeenCalledTimes(1);
      expect(activeElementDuringOpenChat).toBe(document.body);
    } finally {
      window.removeEventListener(CHAT_DRAWER_OPEN_EVENT, onOpenChat);
    }
  });

  it("preserves view-switching focus by not refocusing the old opener on managesFocus actions", () => {
    const openCareerSpy = vi.spyOn(useCareerStore.getState(), "openCareer");
    const closeProjectSpy = vi
      .spyOn(useDocumentStore.getState(), "closeProject")
      .mockImplementation(() => {});
    const setSectionSpy = vi.spyOn(
      useSpacesStore.getState(),
      "setPendingPickerSection",
    );

    try {
      render(
        <div>
          <button type="button" data-testid="opener">
            Workspace opener
          </button>
          <CommandPalette />
        </div>,
      );

      const opener = screen.getByTestId("opener");
      opener.focus();
      const openerFocusSpy = vi.spyOn(opener, "focus");

      openPaletteWithShortcut();
      fireEvent.click(screen.getByText("Open Career database"));

      expect(openCareerSpy).toHaveBeenCalledWith("database");
      expect(openerFocusSpy).not.toHaveBeenCalled();
      expect(document.activeElement).not.toBe(opener);

      // Also verify settings navigation action skips refocusing opener.
      opener.focus();
      openerFocusSpy.mockClear();
      openPaletteWithShortcut();
      fireEvent.click(screen.getByText("Open Appearance settings"));

      expect(setSectionSpy).toHaveBeenCalledWith("settings");
      expect(closeProjectSpy).toHaveBeenCalledTimes(1);
      expect(openerFocusSpy).not.toHaveBeenCalled();
    } finally {
      openCareerSpy.mockRestore();
      closeProjectSpy.mockRestore();
      setSectionSpy.mockRestore();
    }
  });

  it("announces routing progress, AI suggestions, and empty results via polite ARIA live region", async () => {
    vi.useFakeTimers();
    canUseAiAssistMock.mockReturnValue(true);

    const suggestionDeferred = createDeferred<string>();
    const emptyDeferred = createDeferred<string>();
    aiCompleteMock
      .mockReturnValueOnce(suggestionDeferred.promise)
      .mockReturnValueOnce(emptyDeferred.promise);

    render(<CommandPalette />);
    openPaletteWithShortcut();

    const dialog = screen.getByRole("dialog", { name: "Command palette" });
    const list = dialog.querySelector("[cmdk-list]");
    expect(list).not.toBeNull();
    expect(list).toHaveAttribute("aria-busy", "false");

    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveAttribute("aria-atomic", "true");
    expect(status).toHaveClass("sr-only");
    expect(status).toHaveTextContent("");

    // Decorative Sparkles icon in the input bar is hidden from assistive tech.
    const decorativeIcons = dialog.querySelectorAll('svg[aria-hidden="true"]');
    expect(decorativeIcons.length).toBeGreaterThanOrEqual(1);

    const input = screen.getByPlaceholderText(
      "Type a command or ask about this project…",
    );
    fireEvent.change(input, { target: { value: "make pdf dark mode" } });

    expect(list).toHaveAttribute("aria-busy", "true");
    expect(status).toHaveTextContent("Routing your request…");

    // Loader2 spinner is also decorative (aria-hidden="true").
    const spinner = dialog.querySelector(
      'svg.animate-spin[aria-hidden="true"]',
    );
    expect(spinner).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });

    await act(async () => {
      suggestionDeferred.resolve(
        JSON.stringify({ id: "toggle-pdf-dark-mode" }),
      );
      await Promise.resolve();
    });

    expect(list).toHaveAttribute("aria-busy", "false");
    expect(status).toHaveTextContent("AI suggestion: Toggle PDF dark mode");

    // When routing yields no matching action, announce empty results.
    fireEvent.change(input, { target: { value: "zzzzzz unknown query" } });
    expect(status).toHaveTextContent("Routing your request…");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });

    await act(async () => {
      emptyDeferred.resolve(JSON.stringify({ id: "ask" }));
      await Promise.resolve();
    });

    expect(list).toHaveAttribute("aria-busy", "false");
    expect(status).toHaveTextContent("No matching commands.");
  });

  it("dispatches OPEN_SIDEBAR_SECTION_EVENT for all scientific writing panels and scopes Resume Organizer to resume spaces", () => {
    const receivedSections: string[] = [];
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<{ section?: string }>).detail;
      if (detail?.section) receivedSections.push(detail.section);
    };
    window.addEventListener(OPEN_SIDEBAR_SECTION_EVENT, listener);

    const expectedCommands: Array<{ label: string; section: string }> = [
      { label: "Open Files", section: "files" },
      { label: "Open Outline", section: "outline" },
      { label: "Open BibTeX", section: "bibliography" },
      { label: "Open Zotero", section: "zotero" },
      { label: "Open Comments", section: "comments" },
      { label: "Open Environment", section: "environment" },
    ];

    try {
      // Manuscript project -> 6 scientific writing commands, no Resume Organizer
      useDocumentStore.setState({ projectRoot: "/tmp/neurips-paper" });
      useSpacesStore.setState({ spaces: [] });

      render(<CommandPalette />);
      openPaletteWithShortcut();
      expect(
        screen.queryByText("Open Resume Organizer"),
      ).not.toBeInTheDocument();
      openPaletteWithShortcut();

      for (const { label } of expectedCommands) {
        openPaletteWithShortcut();
        fireEvent.click(screen.getByText(label));
      }

      expect(receivedSections).toEqual(
        expectedCommands.map((cmd) => cmd.section),
      );

      // Switch to a resume project -> Open Resume Organizer appears and dispatches
      act(() => {
        useDocumentStore.setState({ projectRoot: "/tmp/senior-resume" });
      });

      openPaletteWithShortcut();
      const resumeCmd = screen.getByText("Open Resume Organizer");
      expect(resumeCmd).toBeInTheDocument();
      fireEvent.click(resumeCmd);
      expect(receivedSections).toEqual([
        ...expectedCommands.map((cmd) => cmd.section),
        "resume-organizer",
      ]);
    } finally {
      window.removeEventListener(OPEN_SIDEBAR_SECTION_EVENT, listener);
    }
  });
});
