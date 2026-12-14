import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SettingsDialog } from "@/components/settings-dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useSettingsStore } from "@/stores/settings-store";
import { useSpacesStore } from "@/stores/spaces-store";

const mockInvoke = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

function renderSettings(open = true) {
  return render(
    <TooltipProvider>
      <SettingsDialog open={open} appVersion="1.4.0" />
    </TooltipProvider>,
  );
}

describe("SettingsDialog top tabs and SettingsField primitives", () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "list_ollama_models") {
        return [
          {
            name: "llama3.2",
            chatCapable: true,
            embeddingCapable: false,
            visionCapable: false,
          },
          {
            name: "qwen2.5",
            chatCapable: true,
            embeddingCapable: false,
            visionCapable: false,
          },
        ];
      }
      if (cmd === "ollama_status") {
        return {
          connected: true,
          base_url: "http://localhost:11434",
          chatModels: 2,
        };
      }
      if (cmd === "list_claude_sessions") return [];
      return undefined;
    });

    useSettingsStore.setState({
      agentBackend: "native-ollama",
      nativeOllamaModel: null,
      nativeNumCtx: 8192,
      nativeTemperature: 0.4,
      nativeKeepAlive: "10m",
      embedModel: null,
      embedBaseUrl: null,
      compilerBackend: "tectonic",
    });
    useSpacesStore.setState({
      pendingSettingsDetailSection: null,
    });
  });

  it("renders a horizontal top Tabs bar without an inner aside sidebar and shows full subtitles in panel headers", async () => {
    const { container } = renderSettings();

    expect(container.querySelector("aside")).toBeNull();

    const tablist = screen.getByRole("tablist", { name: "Settings sections" });
    expect(tablist).toBeInTheDocument();

    const expectedTabs = [
      "Provider",
      "Environment",
      "AI Features",
      "Personalization",
      "Editor",
      "Appearance",
      "Compilation",
    ];
    for (const label of expectedTabs) {
      expect(screen.getByRole("tab", { name: label })).toBeInTheDocument();
    }

    // Active Provider panel shows its full meta subtitle in the header
    expect(screen.getByText("Ollama / Claude / API")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Provider" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("supports roving tab keyboard navigation across sections", async () => {
    const user = userEvent.setup();
    renderSettings();

    const providerTab = screen.getByRole("tab", { name: "Provider" });
    providerTab.focus();
    expect(providerTab).toHaveFocus();

    await user.keyboard("{ArrowRight}");

    const environmentTab = screen.getByRole("tab", { name: "Environment" });
    expect(environmentTab).toHaveFocus();
    expect(environmentTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Python / Skills")).toBeInTheDocument();

    await user.keyboard("{ArrowLeft}");
    expect(providerTab).toHaveFocus();
    expect(providerTab).toHaveAttribute("aria-selected", "true");
  });

  it("exposes a labeled search input that filters tabs and auto-selects the first matching section", async () => {
    const user = userEvent.setup();
    renderSettings();

    const searchInput = screen.getByRole("searchbox", {
      name: "Search settings",
    });
    expect(searchInput).toBeInTheDocument();

    await user.type(searchInput, "tectonic");

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Compilation" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });
    expect(screen.queryByRole("tab", { name: "Provider" })).toBeNull();
    expect(
      screen.getByText("Engine / Auto-compile / Preview"),
    ).toBeInTheDocument();

    // Unmatched query displays empty state
    await user.clear(searchInput);
    await user.type(searchInput, "zzzz-nonexistent-setting");

    expect(
      screen.getByText("No settings match your search."),
    ).toBeInTheDocument();
  });

  it("replaces all native selects with shared Select comboboxes in Provider and Compilation panels", async () => {
    const user = userEvent.setup();
    const { container } = renderSettings();

    // Provider panel has zero raw <select> elements
    expect(container.querySelectorAll("select")).toHaveLength(0);

    const backendSelect = screen.getByRole("combobox", {
      name: "Agent backend",
    });
    expect(backendSelect).toBeInTheDocument();

    const chatModelSelect = screen.getByRole("combobox", {
      name: "Chat model",
    });
    expect(chatModelSelect).toBeInTheDocument();
    await waitFor(() => {
      expect(chatModelSelect).toHaveTextContent("Auto (first chat model)");
    });

    // Switch to Compilation tab and confirm Engine uses shared Select
    await user.click(screen.getByRole("tab", { name: "Compilation" }));
    expect(container.querySelectorAll("select")).toHaveLength(0);

    const engineSelect = screen.getByRole("combobox", { name: "Engine" });
    expect(engineSelect).toBeInTheDocument();
    expect(engineSelect).toHaveTextContent("Tectonic");
  });

  it("links keep_alive validation error to the input via aria-describedby and aria-invalid", async () => {
    renderSettings();

    const keepAliveInput = screen.getByLabelText(
      "Keep model loaded (keep_alive)",
    );
    expect(keepAliveInput).not.toHaveAttribute("aria-invalid", "true");

    fireEvent.focus(keepAliveInput);
    fireEvent.change(keepAliveInput, { target: { value: "invalid-duration" } });
    fireEvent.blur(keepAliveInput);

    await waitFor(() => {
      expect(keepAliveInput).toHaveAttribute("aria-invalid", "true");
    });

    const describedBy = keepAliveInput.getAttribute("aria-describedby") ?? "";
    const errorEl = screen.getByRole("alert");
    expect(errorEl).toHaveTextContent(/Reverted to 10m/);
    expect(describedBy.split(" ")).toContain(errorEl.id);
  });

  it("links Chat model fetch error to the Select trigger via aria-describedby and aria-invalid", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "list_ollama_models") {
        throw new Error("Connection refused on 11434");
      }
      if (cmd === "ollama_status") {
        return {
          connected: false,
          base_url: "http://localhost:11434",
          chatModels: 0,
        };
      }
      if (cmd === "list_claude_sessions") return [];
      return undefined;
    });

    renderSettings();

    const chatModelSelect = screen.getByRole("combobox", {
      name: "Chat model",
    });

    await waitFor(() => {
      expect(chatModelSelect).toHaveAttribute("aria-invalid", "true");
    });

    const describedBy = chatModelSelect.getAttribute("aria-describedby") ?? "";
    const errorEl = screen.getByRole("alert");
    expect(errorEl).toHaveTextContent("Connection refused on 11434");
    expect(describedBy.split(" ")).toContain(errorEl.id);
  });

  it("preserves mounted-while-hidden lifecycle, skips Ollama polling while hidden, and supports pendingSettingsDetailSection routing", async () => {
    useSpacesStore.setState({ pendingSettingsDetailSection: "editor" });

    const { rerender } = render(
      <TooltipProvider>
        <SettingsDialog open={false} appVersion="1.4.0" />
      </TooltipProvider>,
    );

    expect(screen.queryByRole("tablist")).toBeNull();
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "list_ollama_models",
      expect.anything(),
    );
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "ollama_status",
      expect.anything(),
    );

    rerender(
      <TooltipProvider>
        <SettingsDialog open={true} appVersion="1.4.0" />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Editor" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });
    expect(screen.getByText("Vim / Spell check")).toBeInTheDocument();
  });

  it("supports modal variant with initialSection routing and clears stale search query", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <TooltipProvider>
        <SettingsDialog
          open={true}
          appVersion="1.4.0"
          variant="modal"
          initialSection="compilation"
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Compilation" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });

    const searchInput = screen.getByRole("searchbox", {
      name: "Search settings",
    });
    await user.type(searchInput, "tectonic");
    expect(screen.queryByRole("tab", { name: "AI Features" })).toBeNull();

    // Closing and reopening to a different section clears the prior search filter
    rerender(
      <TooltipProvider>
        <SettingsDialog
          open={false}
          appVersion="1.4.0"
          variant="modal"
          initialSection={null}
        />
      </TooltipProvider>,
    );

    rerender(
      <TooltipProvider>
        <SettingsDialog
          open={true}
          appVersion="1.4.0"
          variant="modal"
          initialSection="ai"
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "AI Features" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });
  });

  it("renders accessible overflow scroll buttons with edge fades and auto-scrolls the active tab into view", async () => {
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      });

    try {
      useSpacesStore.setState({ pendingSettingsDetailSection: "compilation" });
      renderSettings();

      const tablist = screen.getByRole("tablist", {
        name: "Settings sections",
      });
      const compilationTab = screen.getByRole("tab", { name: "Compilation" });

      let mockScrollLeft = 0;
      Object.defineProperty(tablist, "clientWidth", {
        configurable: true,
        value: 360,
      });
      Object.defineProperty(tablist, "scrollWidth", {
        configurable: true,
        value: 720,
      });
      Object.defineProperty(tablist, "scrollLeft", {
        configurable: true,
        get: () => mockScrollLeft,
        set: (value: number) => {
          mockScrollLeft = value;
        },
      });
      vi.spyOn(tablist, "getBoundingClientRect").mockReturnValue({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 360,
        bottom: 36,
        width: 360,
        height: 36,
        toJSON: () => ({}),
      });
      vi.spyOn(compilationTab, "getBoundingClientRect").mockImplementation(
        () => ({
          x: 600 - mockScrollLeft,
          y: 0,
          left: 600 - mockScrollLeft,
          top: 0,
          right: 710 - mockScrollLeft,
          bottom: 32,
          width: 110,
          height: 32,
          toJSON: () => ({}),
        }),
      );

      // Trigger resize to run scrollActiveTabIntoView with mocked geometry
      fireEvent(window, new Event("resize"));

      // Compilation tab should be scrolled into view
      expect(mockScrollLeft).toBeGreaterThan(0);

      // Left scroll button should appear with accessible label and non-trapping tabIndex
      const leftButton = await screen.findByRole("button", {
        name: "Scroll settings tabs left",
      });
      expect(leftButton).toHaveAttribute("tabindex", "-1");

      // Clicking left scroll button shifts scrollLeft backward and reveals right button
      const prevScrollLeft = mockScrollLeft;
      fireEvent.click(leftButton);
      expect(mockScrollLeft).toBeLessThan(prevScrollLeft);

      const rightButton = await screen.findByRole("button", {
        name: "Scroll settings tabs right",
      });
      expect(rightButton).toHaveAttribute("tabindex", "-1");
    } finally {
      rafSpy.mockRestore();
    }
  });
});
